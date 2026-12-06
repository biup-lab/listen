/* 가짜 Firebase·Gemini로 서버 흐름 전체를 돌려 보는 시험 */
const Module = require('module'), fs = require('fs'), path = require('path'), assert = require('assert');
const { execFileSync } = require('child_process');
const L = require('../lib'), A = require('../audio');

// ---- 순수 로직 ----
let p = L.planChunks(1500); assert.equal(p.length, 3); assert.equal(p[0].len, 606); assert.equal(p[2].len, 300);
p = L.planChunks(1230); assert.equal(p.length, 2); assert.equal(p[1].len, 630);            // 짧은 꼬리는 앞에 붙임
assert.equal(L.planChunks(650).length, 1);
let s = L.parseLines('[0:05] 안녕하세요\n시각 없는 줄\n**[1:10]** 두번째\n[00:02:00] 세번째\n없음\n[99:00] 벗어남', 600, 1206);
assert.equal(s.length, 4); assert.equal(s[0].text, '안녕하세요 시각 없는 줄'); assert.equal(s[0].start, 605); assert.equal(s[2].start, 720); assert.equal(s[3].start, 1206);
const plan2 = L.planChunks(1500);
const m = L.mergeChunks(plan2, [[{ start: 590, end: 601, text: 'A' }, { start: 604, end: 606, text: 'B-dup' }], [{ start: 600, end: 602, text: 'A-dup' }, { start: 604, end: 700, text: 'B' }], []]);
assert.deepEqual(m.map(x => x.text), ['A', 'B-dup', 'B']);
// 이음매: 같은 말을 양쪽 조각이 잡아도 한 번만, 시각이 어긋나도 빠지지 않게
const m2 = L.mergeChunks(plan2, [[{ start: 598, end: 603, text: '네 그럼 금요일까지 보내드릴게요.' }, { start: 604.2, end: 606, text: '감사합니다' }], [{ start: 602.5, end: 604, text: '금요일까지 보내드릴게요' }, { start: 602.6, end: 610, text: '감사합니다 원장님' }, { start: 611, end: 620, text: '네' }, { start: 612, end: 620, text: '네' }], []]);
assert.deepEqual(m2.map(x => x.text), ['네 그럼 금요일까지 보내드릴게요.', '감사합니다 원장님', '네', '네']);
const o = L.parseSum('제목: 블로그 일정\n경로: 업무 > 식스 영어학원 > 김학성 원장님\n요약:\n- 하나\n- 둘\n할 일:\n- 원고 보내기 (금요일) [나] @3:20\n약속:\n- 없음\n합의:\n- 주 2회\n핵심:\n- 포인트\n주제: 블로그\n흐름:\n- 0:00~3:20 | 핵심 | 일정');
assert.equal(o.path.length, 3); assert.equal(o.todos[0].owner, '나'); assert.equal(o.todos[0].at, 200); assert.equal(o.flow[0].e, 200);
const F = L.defaultFolders(); const e1 = L.ensurePath(F, ['업무', '식스 영어학원']); const e2 = L.ensurePath(F, ['업무', '식스영어학원']);
assert.ok(e1.changed && !e2.changed && e1.id === e2.id); assert.equal(L.folderNames(F), '내 브랜딩, 개인, 업무 > 식스 영어학원');
console.log('순수 로직 통과');

// ---- 가짜 Firestore / Storage / Gemini ----
const docs = new Map(); const meta = []; let calls = 0, failOnce = true, truncOnce = true;
const ref = pth => ({ path: pth, get: async () => snap(pth), set: async (v, o) => write(pth, v, o), delete: async () => { docs.delete(pth); } });
const snap = pth => ({ exists: docs.has(pth), data: () => docs.has(pth) ? JSON.parse(JSON.stringify(docs.get(pth))) : undefined });
function write(pth, v, o) { if (o && o.merge && docs.has(pth)) { const cur = docs.get(pth); for (const k in v) cur[k] = (v[k] && typeof v[k] === 'object' && !Array.isArray(v[k]) && cur[k] && typeof cur[k] === 'object') ? { ...cur[k], ...v[k] } : v[k]; } else docs.set(pth, JSON.parse(JSON.stringify(v))); }
const fakeDb = { doc: ref, runTransaction: async fn => fn({ get: async r => snap(r.path), set: (r, v, o) => write(r.path, v, o) }) };
let SRC;
const fakeStorage = { bucket: () => ({ file: () => ({ download: async ({ destination }) => fs.copyFileSync(SRC, destination), setMetadata: async mm => { meta.push(mm.metadata.kick); } }) }) };
let impl = async ({ contents, config }) => {
  calls++; const parts = contents[0].parts;
  if (parts[0].inlineData) {
    assert.ok(parts[0].inlineData.data.length > 1000);
    if (failOnce) { failOnce = false; throw Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 }); }
    if (truncOnce && calls > 3) { truncOnce = false; return { text: '[0:01] 잘린 조각', candidates: [{ finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }; }
    return { text: `[0:02] 시작 말 ${calls}\n[5:00] 가운데 말 ${calls}\n이어지는 줄`, candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9600, candidatesTokenCount: 800 } };
  }
  assert.ok(config.systemInstruction.includes('업무 > 식스 영어학원'));
  return { text: '제목: 블로그 일정\n경로: 업무 > 식스 영어학원 > 김학성 원장님\n요약:\n- 하나\n할 일:\n- 없음\n약속:\n- 없음\n합의:\n- 없음\n핵심:\n- 없음\n주제: 블로그\n흐름:\n- 0:00~25:00 | 핵심 | 일정', candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3000, candidatesTokenCount: 300 } };
};
class FakeAI { constructor() { this.models = { generateContent: a => impl(a) }; } }
const handlers = {};
const fakes = {
  'firebase-functions/v2/storage': { onObjectFinalized: (o, h) => (handlers.new = h), onObjectMetadataUpdated: (o, h) => (handlers.kick = h) },
  'firebase-functions/logger': { info() {}, warn() {}, error(...a) { console.log('LOGERR', JSON.stringify(a)); } },
  'firebase-admin/app': { initializeApp() {} }, 'firebase-admin/firestore': { getFirestore: () => fakeDb }, 'firebase-admin/storage': { getStorage: () => fakeStorage },
  '@google/genai': { GoogleGenAI: FakeAI },
};
const orig = Module._load; Module._load = function (req, ...r) { return fakes[req] || orig.call(this, req, ...r); };
const realSetTimeout = global.setTimeout; global.setTimeout = (f, ms, ...a) => realSetTimeout(f, ms > 3000 && ms < 100000 ? 5 : ms, ...a); // 재시도 대기 줄이기

(async () => {
  const tmp = fs.mkdtempSync('/tmp/listen-test-'); SRC = path.join(tmp, 'in.m4a');
  execFileSync(A.FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1500', '-c:a', 'aac', '-b:a', '64k', SRC], { stdio: 'ignore' });
  const d = await A.normalize(SRC, path.join(tmp, 'n.mp3')); assert.ok(Math.abs(d - 1500) < 2, 'dur ' + d);
  await A.cut(path.join(tmp, 'n.mp3'), path.join(tmp, 'c.mp3'), 600, 606);
  const cd = await A.normalize(path.join(tmp, 'c.mp3'), path.join(tmp, 'c2.mp3')); assert.ok(Math.abs(cd - 606) < 2, 'cut ' + cd);
  console.log('오디오 변환·자르기 통과', d.toFixed(1), cd.toFixed(1));

  const rec = { id: 'r1', name: '식스김학성원장님', date: Date.now(), status: 'wait', srv: 1, segments: [], text: '', done: {}, cost: { groq: 0, inTok: 0, outTok: 0 }, updatedAt: Date.now() + 5000 };
  docs.set('users/u1/records/r1', { j: JSON.stringify(rec), u: rec.updatedAt });
  docs.set('users/u1/meta/settings', { j: JSON.stringify({ me: '안두현', title: '대표님', groqKey: 'x' }) });
  const Fs = L.defaultFolders(); L.ensurePath(Fs, ['업무', '식스 영어학원']); docs.set('users/u1/meta/folders', { j: JSON.stringify(Fs) });
  require('../index.js');
  const ev = (k, extra = {}) => ({ data: { name: 'users/u1/audio/r1', size: '100', generation: '7', metadata: extra } });

  // (a) 예전 방식 기록은 건드리지 않음
  docs.set('users/u1/records/old', { j: JSON.stringify({ id: 'old', status: 'wait', segments: [] }), u: 1 });
  await handlers.new({ data: { name: 'users/u1/audio/old', size: '1', generation: '1' } });
  assert.equal(JSON.parse(docs.get('users/u1/records/old').j).status, 'wait');

  // (b) 정상 처리: 429 한 번, 잘림 한 번을 스스로 넘긴다
  await handlers.new(ev());
  let r = JSON.parse(docs.get('users/u1/records/r1').j);
  assert.equal(r.status, 'done', r.error); assert.equal(r.ai.title, '블로그 일정'); assert.ok(Math.abs(r.dur - 1500) < 2);
  assert.ok(r.updatedAt > rec.updatedAt, '폰 시계가 앞서도 서버 기록이 이긴다');
  const starts = r.segments.map(x => Math.round(x.start));
  assert.ok(starts.includes(2) && starts.includes(300) && starts.includes(900) && starts.includes(1500), JSON.stringify(starts));
  assert.ok(r.segments.some(x => x.text.includes('이어지는 줄')));
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] >= starts[i - 1]);
  const F2 = JSON.parse(docs.get('users/u1/meta/folders').j); const leaf = F2.find(f => f.name === '김학성 원장님');
  assert.ok(leaf && r.folderId === leaf.id); assert.equal(F2.filter(f => f.name === '식스 영어학원').length, 1);
  assert.ok(!docs.has('users/u1/jobs/r1')); assert.ok(docs.get('users/u1/jobs/_usage').usd > 0);
  assert.ok(r.cost.gIn > 20000);
  console.log('정상 처리 통과 — 구간', r.segments.length, '개, Gemini 호출', calls, '회');

  // (c) 끝난 기록은 다시 처리하지 않음
  const before = calls; await handlers.kick(ev(0, { kick: 'r:1' })); assert.equal(calls, before);

  // (d) 실패 → 진짜 원인이 기록에 남고, 다시 시도(kick)로 이어서 처리
  const rec2 = { ...rec, id: 'r2', updatedAt: 1 }; docs.set('users/u1/records/r2', { j: JSON.stringify(rec2), u: 1 });
  const evt2 = x => ({ data: { name: 'users/u1/audio/r2', size: '100', generation: '9', metadata: x } });
  let block = true, n403 = 0;
  const wrap = async ({ contents }) => { if (block && contents[0].parts[0].inlineData && ++n403 > 1) throw Object.assign(new Error('PERMISSION_DENIED: aiplatform.endpoints.predict'), { status: 403 }); return { text: contents[0].parts[0].inlineData ? '[0:03] 말' : '제목: 재시도\n경로: 개인\n요약:\n- 하나', candidates: [{ finishReason: 'STOP' }], usageMetadata: {} }; };
  impl = wrap;
  await handlers.new(evt2({}));
  r = JSON.parse(docs.get('users/u1/records/r2').j);
  assert.equal(r.status, 'err'); assert.ok(/403/.test(r.error) && /PERMISSION_DENIED/.test(r.error), r.error);
  const kept = Object.keys(docs.get('users/u1/jobs/r2').chunks || {}).length; assert.ok(kept >= 1, '끝난 조각은 남아 있어야 함');
  block = false; let sttCalls = 0; impl = async a => { if (a.contents[0].parts[0].inlineData) sttCalls++; return wrap(a); };
  await handlers.kick(evt2({ kick: 'r:2' }));
  r = JSON.parse(docs.get('users/u1/records/r2').j);
  assert.equal(r.status, 'done', r.error); assert.equal(sttCalls, 3 - kept, '끝난 조각은 다시 받지 않는다');
  console.log('실패 문구·이어하기 통과 —', '남아 있던 조각', kept, '/ 새로 받은 조각', sttCalls);

  // (e) 하루 한도
  docs.set('users/u1/jobs/_usage', { day: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date()), usd: 5 });
  docs.set('users/u1/records/r3', { j: JSON.stringify({ ...rec, id: 'r3', updatedAt: 1 }), u: 1 });
  await handlers.new({ data: { name: 'users/u1/audio/r3', size: '100', generation: '1' } });
  r = JSON.parse(docs.get('users/u1/records/r3').j); assert.equal(r.status, 'err'); assert.ok(/한도/.test(r.error), r.error);
  console.log('하루 한도 통과:', r.error);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('전체 통과'); process.exit(0);
})().catch(e => { console.error('실패', e); process.exit(1); });

