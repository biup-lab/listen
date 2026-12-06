/* 리슨 서버
   녹음 파일이 저장소(users/{uid}/audio/{id})에 올라오면
   받아쓰기 → 요약 → 폴더 분류까지 끝내고 기록(users/{uid}/records/{id})에 써 넣는다.
   폰·브라우저가 꺼져 있어도 여기서 끝까지 진행된다. */
const { onObjectFinalized, onObjectMetadataUpdated } = require('firebase-functions/v2/storage');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');
const { GoogleGenAI } = require('@google/genai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('./lib');
const A = require('./audio');

/* ---- 설정 ---- */
const REGION = 'us-central1';                    // 저장소(버킷) 위치와 같아야 한다
const BUCKET = 'biup-listen.firebasestorage.app';
const DEF_MODEL = 'gemini-3.5-flash';
const DAILY_CAP_KRW = 1000;                      // 하루 사용 한도(원). 설정의 capKrw가 있으면 그 값
const CHUNK_SEC = 600, OVERLAP = 6, PARALLEL = 3;
const RUN_BUDGET_MS = +process.env.LISTEN_BUDGET_MS || 400000;                    // 이 시간이 지나면 저장하고 이어서 실행
const MAX_BYTES = 1500 * 1024 * 1024;

initializeApp();
const db = getFirestore();
const sleep = ms => new Promise(r => setTimeout(r, ms));
let _ai = null;
const ai = () => _ai || (_ai = new GoogleGenAI({ vertexai: true, project: process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT, location: 'global' }));

const opts = { bucket: BUCKET, region: REGION, memory: '2GiB', cpu: 2, timeoutSeconds: 540, concurrency: 1, maxInstances: 3, retry: false };
exports.listenOnUpload = onObjectFinalized(opts, ev => handle(ev, 'new'));
exports.listenOnKick = onObjectMetadataUpdated(opts, ev => handle(ev, 'kick'));

/* ---- Gemini 호출: 일시적 오류는 기다렸다 다시 ---- */
function withTimeout(p, ms) {
  let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('ETIMEDOUT: Gemini 응답이 너무 늦습니다')), ms); })]).finally(() => clearTimeout(t));
}
async function gen(model, parts, config, usage) {
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await withTimeout(ai().models.generateContent({ model, contents: [{ role: 'user', parts }], config }), 240000);
      const u = r.usageMetadata || {};
      usage.in += u.promptTokenCount || 0;
      usage.out += (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0);
      return { text: r.text || '', finish: (r.candidates && r.candidates[0] && r.candidates[0].finishReason) || '' };
    } catch (e) {
      last = e; const st = e.status || 0, m = String(e.message || e);
      if (config.audioTimestamp && st === 400 && /audio.?timestamp/i.test(m)) { config = { ...config }; delete config.audioTimestamp; continue; }
      const again = st === 429 || st >= 500 || /RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|INTERNAL/i.test(m);
      if (!again || i === 4) break;
      logger.warn('gemini 다시 시도', { i, st, m: m.slice(0, 200) });
      await sleep([4000, 12000, 30000, 60000][i] * (0.7 + Math.random() * 0.6));
    }
  }
  throw last;
}
function friendly(e) {
  const st = e.status || 0, m = String(e.message || e).replace(/\s+/g, ' ');
  if (e.userMsg) return m;
  if (st === 429 || /RESOURCE_EXHAUSTED/.test(m)) return 'Gemini가 지금 요청을 너무 많이 받고 있습니다. 몇 분 뒤 다시 시도하세요. (429)';
  if (st === 403 || /PERMISSION_DENIED/.test(m)) return '서버가 Gemini를 쓸 권한이 없습니다. (403) ' + m.slice(0, 160);
  if (st === 404 || /NOT_FOUND/.test(m)) return 'Gemini 모델을 찾지 못했습니다. (404) ' + m.slice(0, 160);
  return '서버 처리 중 오류: ' + m.slice(0, 220);
}
const userErr = msg => Object.assign(new Error(msg), { userMsg: true });

/* ---- 기록 문서 고치기: 최신 내용을 읽어 그 위에 덮어쓴다 ---- */
function patchRec(ref, fn) {
  return db.runTransaction(async t => {
    const s = await t.get(ref); if (!s.exists) return null;
    const d = s.data(); if (d.deleted) return null;
    let r; try { r = JSON.parse(d.j); } catch { return null; }
    if (fn(r) === false) return r;
    const u = Math.max(Date.now(), (r.updatedAt || 0) + 1, (d.u || 0) + 1);
    r.updatedAt = u; t.set(ref, { j: JSON.stringify(r), u });
    return r;
  });
}
async function readJ(ref) { const s = await ref.get(); if (!s.exists) return null; try { return JSON.parse(s.data().j); } catch { return null; } }
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());

async function handle(ev, kind) {
  const name = ev.data.name || '';
  const m = name.match(/^users\/([^/]+)\/audio\/([^/]+)$/); if (!m) return;
  const [, uid, id] = m;
  const kick = (ev.data.metadata && ev.data.metadata.kick) || '';
  const gen_ = String(ev.data.generation || '');
  const recRef = db.doc(`users/${uid}/records/${id}`), jobRef = db.doc(`users/${uid}/jobs/${id}`);
  const t0 = Date.now();

  /* 1) 이 일을 맡을지 정하고 잠근다 (같은 파일을 두 번 처리하지 않게) */
  const start = await db.runTransaction(async t => {
    const [rs, js] = [await t.get(recRef), await t.get(jobRef)];
    if (!rs.exists || rs.data().deleted) return null;
    let rec; try { rec = JSON.parse(rs.data().j); } catch { return null; }
    if (rec.status === 'done') return null;
    if (kind === 'new' && !rec.srv) return null;           // 예전 방식(폰에서 처리)으로 올린 파일은 건드리지 않는다
    let job = js.exists ? js.data() : {};
    if (kind === 'kick' && (!kick || kick === job.lastKick)) return null;
    const cont = kind === 'kick' && kick.startsWith('c:');
    if (job.lockAt && t0 - job.lockAt < 570000 && !cont) return null; // 이미 처리 중
    if (job.gen && job.gen !== gen_) job = {};             // 파일이 새로 올라왔으면 처음부터
    const next = { lockAt: t0, lastKick: kick || job.lastKick || '', gen: gen_, cont: cont ? (job.cont || 0) : 0, dur: job.dur || 0, chunks: job.chunks || {}, in: cont ? (job.in || 0) : 0, out: cont ? (job.out || 0) : 0 };
    t.set(jobRef, next);
    const u = Math.max(Date.now(), (rec.updatedAt || 0) + 1, (rs.data().u || 0) + 1);
    rec.status = 'stt'; rec.srv = 1; delete rec.error; if (!cont) rec.prog = 0; rec.updatedAt = u;
    t.set(recRef, { j: JSON.stringify(rec), u });
    return { rec, job: next };
  });
  if (!start) return;
  const { rec, job } = start;
  const usage = { in: job.in || 0, out: job.out || 0 };
  const tmp = os.tmpdir(), src = path.join(tmp, id + '.src'), mp3 = path.join(tmp, id + '.mp3');
  const rm = f => { try { fs.unlinkSync(f); } catch {} };

  try {
    const set = (await readJ(db.doc(`users/${uid}/meta/settings`))) || {};
    const model = set.gModel || DEF_MODEL;
    const rate = { in: +set.gInRate || 1, out: +set.gOutRate || 4, krw: +set.krw || 1400 };
    const cap = +set.capKrw || DAILY_CAP_KRW;
    const useRef = db.doc(`users/${uid}/jobs/_usage`);
    const use = (await useRef.get()).data() || {};
    if (use.day === today() && (use.usd || 0) * rate.krw >= cap) throw userErr(`오늘 사용 한도(₩${cap.toLocaleString('ko-KR')})를 넘었습니다. 내일 다시 시도하거나 한도를 올려주세요.`);

    /* 2) 파일을 받아 가볍게 바꾼다 */
    const size = +ev.data.size || 0;
    if (size > MAX_BYTES) throw userErr('파일이 너무 큽니다 (1.5GB까지).');
    const file = getStorage().bucket(BUCKET).file(name);
    await file.download({ destination: src });
    const dur = await A.normalize(src, mp3); rm(src);
    if (!dur || dur < 0.5) throw userErr('녹음에서 소리를 찾지 못했습니다.');
    if (job.dur && Math.abs(job.dur - dur) > 2) job.chunks = {};
    const plan = L.planChunks(dur, CHUNK_SEC, OVERLAP);
    const hint = rec.name ? `${rec.name}님과의 통화입니다.` : '';

    /* 3) 조각별로 받아쓴다. 끝난 조각은 바로 저장해서, 중간에 멈춰도 이어서 한다 */
    const results = plan.map(p => { try { return job.chunks[p.k] ? JSON.parse(job.chunks[p.k]) : null; } catch { return null; } });
    const stt = async (p, depth, tag) => {
      const f = path.join(tmp, `${id}.${tag}.mp3`);
      await A.cut(mp3, f, p.start, p.len);
      const data = fs.readFileSync(f).toString('base64'); rm(f);
      const { text, finish } = await gen(model, [{ inlineData: { mimeType: 'audio/mp3', data } }, { text: L.STT_ASK(hint) }], { temperature: 0, audioTimestamp: true }, usage);
      const segs = L.parseLines(text, p.start, p.start + p.len);
      const bad = (finish && finish !== 'STOP') || L.looksLooped(segs);
      if (!bad) return segs;
      logger.warn('조각이 끝까지 안 나옴', { k: tag, finish, n: segs.length });
      if (depth < 2 && p.len > 120) {                       // 반으로 나눠 다시 받는다
        const half = Math.floor((p.len - (p.len > p.core - p.start ? OVERLAP : 0)) / 2);
        const a = { k: 0, start: p.start, len: half + OVERLAP, core: p.start + half };
        const b = { k: 1, start: p.start + half, len: p.len - half, core: p.start + p.len };
        const ra = await stt(a, depth + 1, tag + 'a'), rb = await stt(b, depth + 1, tag + 'b');
        return L.mergeChunks([a, b], [ra, rb], OVERLAP);
      }
      if (segs.length && !L.looksLooped(segs)) return segs;
      return [{ start: p.start, end: p.start + p.len, text: `[이 구간(${L.ts(p.start)}~${L.ts(p.start + p.len)})은 받아쓰지 못했습니다]` }];
    };
    const todo = plan.filter(p => !results[p.k]);
    let stopped = false, fail = null, doneN = plan.length - todo.length;
    const worker = async () => {
      while (todo.length && !fail) {
        if (Date.now() - t0 > RUN_BUDGET_MS) { stopped = true; return; }
        const p = todo.shift();
        try {
          const segs = await stt(p, 0, 'c' + p.k);
          results[p.k] = segs; doneN++;
          await jobRef.set({ dur, chunks: { [p.k]: JSON.stringify(segs) }, in: usage.in, out: usage.out }, { merge: true });
          await patchRec(recRef, r => { if (r.status === 'done') return false; r.prog = Math.round(doneN / plan.length * 100); r.status = 'stt'; });
        } catch (e) { fail = e; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, worker));
    if (fail) throw fail;

    /* 3-1) 시간이 모자라면 여기까지 저장하고 스스로 이어서 실행 */
    if (stopped && results.some(r => !r)) {
      if ((job.cont || 0) >= 10) throw userErr('녹음이 너무 길어 끝내지 못했습니다. 파일을 나눠서 올려주세요.');
      const k = 'c:' + Date.now();
      await jobRef.set({ lockAt: 0, cont: (job.cont || 0) + 1, in: usage.in, out: usage.out }, { merge: true });
      rm(mp3);
      await file.setMetadata({ metadata: { kick: k } });
      return;
    }

    /* 4) 합치고 요약 */
    const segments = L.mergeChunks(plan, results, OVERLAP);
    await patchRec(recRef, r => { r.status = 'sum'; r.prog = 100; });
    let aiOut;
    if (segments.length) {
      const F0 = (await readJ(db.doc(`users/${uid}/meta/folders`))) || L.defaultFolders();
      const sys = L.sumSystem([set.me, set.title].filter(Boolean).join(' '), L.folderNames(Array.isArray(F0) ? F0 : L.defaultFolders()));
      const user = L.sumUser({ ...rec, segments });
      for (let i = 0; i < 2; i++) {
        const { text } = await gen(model, [{ text: user }], { systemInstruction: sys, temperature: 0.2 }, usage);
        aiOut = L.parseSum(text);
        if (aiOut.title || aiOut.summary.length) break;
        aiOut = null;
      }
      if (!aiOut) throw userErr('받아쓰기는 끝났지만 요약 결과를 읽지 못했습니다. 다시 시도하세요.');
      if (!aiOut.title) aiOut.title = rec.name || '녹음';
    } else aiOut = { title: '대화 내용 없음', topic: '', folder: '', path: [], flow: [], appts: [], summary: ['녹음에서 말소리를 찾지 못했습니다.'], points: [], decisions: [], todos: [] };

    /* 5) 폴더 정하기 */
    let folderId = null;
    const p = aiOut.path && aiOut.path.length ? aiOut.path : (aiOut.folder ? [aiOut.folder] : []);
    if (p.length && !rec.folderLocked) {
      const fref = db.doc(`users/${uid}/meta/folders`);
      folderId = await db.runTransaction(async t => {
        const s = await t.get(fref); let F = null; try { F = s.exists ? JSON.parse(s.data().j) : null; } catch {}
        if (!Array.isArray(F)) F = L.defaultFolders();
        const r = L.ensurePath(F, p);
        if (r.changed || !s.exists) t.set(fref, { j: JSON.stringify(F), u: Date.now() });
        return r.id;
      });
    }

    /* 6) 기록에 써 넣고 마무리 */
    await patchRec(recRef, r => {
      r.segments = segments; r.text = segments.map(s => s.text).join(' '); r.ai = aiOut;
      if (!r.folderLocked) r.folderId = folderId;
      r.dur = dur; r.status = 'done'; r.srv = 1; delete r.error; delete r.prog; delete r.dens;
      r.cost = r.cost || { groq: 0, inTok: 0, outTok: 0 };
      r.cost.gIn = (r.cost.gIn || 0) + usage.in; r.cost.gOut = (r.cost.gOut || 0) + usage.out;
    });
    await jobRef.delete().catch(() => {});
    const usd = usage.in / 1e6 * rate.in + usage.out / 1e6 * rate.out;
    await db.runTransaction(async t => { const s = await t.get(useRef); const d = s.data() || {}; const day = today(); t.set(useRef, { day, usd: (d.day === day ? d.usd || 0 : 0) + usd }); });
    logger.info('정리 끝', { id, dur: Math.round(dur), chunks: plan.length, in: usage.in, out: usage.out, ms: Date.now() - t0 });
  } catch (e) {
    logger.error('정리 실패', { id, msg: String(e.message || e).slice(0, 500), st: e.status || 0 });
    await patchRec(recRef, r => { if (r.status === 'done') return false; r.status = 'err'; r.error = friendly(e); r.srv = 1; }).catch(() => {});
    await jobRef.set({ lockAt: 0, in: usage.in, out: usage.out }, { merge: true }).catch(() => {});
  } finally { rm(src); rm(mp3); }
}
