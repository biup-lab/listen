/* 리슨 서버 — 순수 로직 (받아쓰기 줄 해석, 조각 합치기, 요약 해석, 폴더 경로) */

const ts = s => { s = Math.floor(s || 0); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const norm = s => (s || '').replace(/\s+/g, '').toLowerCase();

function fullDate(t) {
  const d = new Date(t || Date.now());
  const p = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d);
  return p;
}

/* 긴 녹음을 몇 조각으로 나눌지: 조각 길이 T초, 조각끼리 OV초 겹침 */
function planChunks(dur, T = 600, OV = 6) {
  dur = Math.max(0, dur || 0);
  if (dur <= T + 90) return [{ k: 0, start: 0, len: dur, core: dur }];
  let n = Math.ceil(dur / T);
  if (dur - (n - 1) * T < 90) n--; // 마지막 조각이 너무 짧으면 앞 조각에 붙인다
  const out = [];
  for (let k = 0; k < n; k++) {
    const start = k * T;
    const last = k === n - 1;
    const core = last ? dur : (k + 1) * T;
    out.push({ k, start, len: last ? dur - start : T + OV, core });
  }
  return out;
}

/* Gemini가 적은 "[분:초] 말" 줄들을 구간으로. 시각이 없는 줄도 버리지 않고 앞 줄에 붙인다 */
function parseLines(t, offset, endAt) {
  const out = [];
  const maxLen = Math.max(1, endAt - offset);
  for (const raw of String(t || '').split('\n')) {
    const line = raw.trim().replace(/^[*`]+|[*`]+$/g, '').trim();
    if (!line || line === '없음') continue;
    const m = line.match(/^\[?(\d{1,3}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?\]?\s*[-:–]?\s*(.*)$/);
    if (!m) {
      if (out.length) out[out.length - 1].text += ' ' + line;
      else out.push({ start: offset, end: 0, text: line });
      continue;
    }
    let s = m[3] !== undefined ? (+m[1] * 3600 + +m[2] * 60 + +m[3]) : (+m[1] * 60 + +m[2]);
    const text = m[4].replace(/^\*+|\*+$/g, '').trim();
    if (!text || text === '없음') continue;
    if (s > maxLen + 30) s = maxLen; // 조각 길이를 벗어난 시각은 끝으로 당긴다
    const prev = out.length ? out[out.length - 1].start - offset : 0;
    if (s < prev) s = prev; // 시간이 거꾸로 가지 않게
    out.push({ start: offset + s, end: 0, text });
  }
  for (let i = 0; i < out.length; i++) {
    out[i].end = i + 1 < out.length ? Math.max(out[i].start, out[i + 1].start) : Math.max(out[i].start, endAt);
  }
  return out;
}

/* 조각별 결과를 하나로. 겹친 구간은 가운데를 기준으로 나누되, 시각이 조금 어긋나도
   말이 빠지지 않게 양쪽을 살짝 넉넉히 남기고 같은 말만 걸러낸다 (빠지는 것보다 겹치는 편이 낫다) */
function mergeChunks(plan, results, OV = 6) {
  const out = [], SL = 1.5;
  for (let i = 0; i < plan.length; i++) {
    const p = plan[i], segs = results[i] || [];
    const lo = i === 0 ? -1 : p.start + OV / 2 - SL;
    const hi = i === plan.length - 1 ? Infinity : p.core + OV / 2 + SL;
    for (const s of segs) if (s.start >= lo && s.start < hi) out.push({ start: s.start, end: s.end, text: s.text, c: i });
  }
  out.sort((a, b) => a.start - b.start || a.c - b.c);
  const key = t => t.replace(/[\s.,!?~…"'“”‘’]/g, '');
  const clean = [];
  for (const s of out) {
    const t = (s.text || '').trim(); if (!t) continue;
    const pv = clean[clean.length - 1];
    if (pv && Math.abs(s.start - pv.start) < 5) {
      const a = key(pv.text), b = key(t);
      if (a === b && (pv.c !== s.c || Math.abs(s.start - pv.start) < 0.3)) continue; // 이웃 조각이 같은 줄을 두 번 잡음
      if (pv.c !== s.c && a.length > 3 && b.length > 3) {      // 이웃 조각이 같은 말을 조금 다르게 적은 경우
        if (a.includes(b)) continue;
        if (b.includes(a)) { pv.text = t; pv.end = Math.max(pv.end, s.end); continue; }
      }
    }
    clean.push({ start: Math.round(s.start * 10) / 10, end: Math.round(s.end * 10) / 10, text: t, c: s.c });
  }
  for (let i = 0; i < clean.length; i++) { if (i + 1 < clean.length && clean[i].end > clean[i + 1].start) clean[i].end = clean[i + 1].start; delete clean[i].c; }
  return clean;
}

/* 같은 줄을 끝없이 반복하는 오작동 감지 */
function looksLooped(segs) {
  if (segs.length < 12) return false;
  const tail = segs.slice(-10).map(s => s.text);
  return new Set(tail).size <= 2;
}

const STT_ASK = hint => `이 녹음을 한국어로 빠짐없이 받아 적어라. ${hint || ''}
규칙: 말이 시작되는 시각을 [분:초]로 줄 앞에 붙이고, 한 줄에 한두 문장씩 적는다. 예) [0:05] 안녕하세요 대표님
시각은 이 녹음 파일의 처음을 0:00으로 센다. 처음부터 끝까지 건너뛰지 말고 적는다.
요약하거나 다듬지 말고 들리는 그대로 적는다. 말소리가 전혀 없으면 '없음'만 적는다. 다른 설명은 쓰지 않는다.`;

/* ---------- 요약 ---------- */
function parseSum(t) {
  const o = { title: '', topic: '', folder: '', path: [], flow: [], appts: [], summary: [], todos: [], decisions: [], points: [] }; let cur = null;
  for (let line of String(t || '').split('\n')) {
    line = line.trim(); if (!line) continue;
    let m;
    if (m = line.match(/^제목\s*[:：]\s*(.*)/)) { o.title = m[1]; cur = null; continue; }
    if (m = line.match(/^(?:폴더|경로)\s*[:：]\s*(.*)/)) { o.path = m[1].split(/\s*[>›/]\s*/).map(x => x.trim()).filter(Boolean).slice(0, 3); o.folder = o.path[o.path.length - 1] || ''; cur = null; continue; }
    if (/^요약\s*[:：]/.test(line)) { cur = 'summary'; continue; }
    if (/^할\s*일\s*[:：]/.test(line)) { cur = 'todos'; continue; }
    if (/^합의\s*[:：]/.test(line)) { cur = 'decisions'; continue; }
    if (/^약속\s*[:：]/.test(line)) { cur = 'appts'; continue; }
    if (m = line.match(/^주제\s*[:：]\s*(.*)/)) { o.topic = m[1]; cur = null; continue; }
    if (/^핵심\s*[:：]/.test(line)) { cur = 'points'; continue; }
    if (/^흐름\s*[:：]/.test(line)) { cur = 'flow'; continue; }
    if (cur && /^[-•*]/.test(line)) {
      const v = line.replace(/^[-•*]\s*/, ''); if (!v || v === '없음') continue;
      if (cur === 'flow') {
        const fm = v.match(/(\d+):(\d{2})(?::(\d{2}))?\s*[~\-–]\s*(\d+):(\d{2})(?::(\d{2}))?\s*\|\s*(핵심|업무|사적|기타)\s*(?:\|\s*(.*))?/);
        if (fm) { const tt = (a, b, c) => c !== undefined ? (+a * 3600 + +b * 60 + +c) : (+a * 60 + +b); o.flow.push({ s: tt(fm[1], fm[2], fm[3]), e: tt(fm[4], fm[5], fm[6]), k: fm[7] === '업무' ? '핵심' : fm[7], l: (fm[8] || '').trim() }); }
        continue;
      }
      if (cur === 'todos') {
        let at = null; const am = v.match(/\s*@\s*(\d+):(\d{2})\s*$/); let vv = v; if (am) { at = +am[1] * 60 + +am[2]; vv = v.slice(0, am.index); }
        const own = (vv.match(/\[(나|상대)\]\s*$/) || [])[1] || ''; let task = vv.replace(/\s*\[(나|상대)\]\s*$/, '');
        const due = (task.match(/\(([^)]*)\)\s*$/) || [])[1] || ''; task = task.replace(/\s*\([^)]*\)\s*$/, '');
        o.todos.push({ task, owner: own, due, at });
      } else o[cur].push(v);
    }
  }
  return o;
}

function sumSystem(who, folderNames) {
  return `너는 마케팅 대행사 대표의 비서다. 통화나 미팅 녹취록을 읽고 대표가 원문을 다시 읽지 않아도 되게 정리한다.
아래 형식 그대로, 다른 말 없이 출력한다. 마크다운 굵게·제목 기호 금지.
제목: 대화 주제 (18자 이내, 사람 이름 빼고)
경로: 대분류 > 브랜드·학원명 > 사람
요약:
- 핵심 요약 1문장
- 2문장
- 3문장
할 일:
- 해야 할 일 (기한, 없으면 괄호 생략) [나 또는 상대] @언급된 분:초
약속:
- 날짜·시간과 무엇 (예: 10/28 화 오전 10시 플레이스 촬영)
합의:
- 합의·결정·약속된 것
핵심:
- 알아둘 핵심 내용
주제: 이 대화의 메인 주제 (8자 이내, 예: 브랜드 마케팅)
흐름:
- 0:00~3:20 | 핵심 | 무슨 이야기였는지 12자 이내
항목이 없으면 그 칸에 '- 없음'.
녹음 주인은 '나'(${who || '대표'})다. 할 일은 실제로 언급된 것만. '제가 보내드릴게요', '정리해서 드릴게요'처럼 내가 하겠다고 한 말은 빠짐없이 [나] 할 일로 적는다. 만나기로 한 날, 연락하기로 한 날처럼 시간이 정해진 것은 약속에 적는다.
흐름 규칙: 녹취록의 [분:초]를 보고 대화를 처음부터 끝까지 빈틈없이 시간순 구간으로 나눈다. 구간 종류는 핵심(메인 주제에 대한 이야기), 사적(안부·가족·개인 이야기), 기타(그 밖의 업무·인사·잡담) 셋 중 하나. 너무 잘게 쪼개지 말고 1분 미만 구간은 앞뒤에 합친다.
경로 규칙: 1~3단계를 ' > '로 잇는다.
1단계는 반드시 '업무'(고객사·클라이언트 일), '내 브랜딩'(BIUP 자체 일), '개인'(집안일·가족·개인 일) 중 하나.
2단계는 브랜드·학원·회사 이름이 분명하면 그 이름(예: 식스 영어학원), 아니면 주제(예: 영업 상담).
3단계는 대화 상대가 분명하면 '김학성 원장님'처럼 이름+호칭, 아니면 생략.
기존 경로 [${folderNames || ''}] 중 같은 대상이 있으면 그 이름을 글자 그대로 다시 쓴다. 이름이 조금 달라도 같은 곳이면 기존 이름을 쓴다.`;
}

function sumUser(rec) {
  const body = (rec.segments || []).map(s => `[${ts(s.start)}] ${s.text}`).join('\n').slice(0, 200000);
  return `상대: ${rec.name || '알 수 없음'}\n날짜: ${fullDate(rec.date)}\n\n녹취록:\n${body}`;
}

/* ---------- 폴더 ---------- */
function folderNames(F) {
  const kids = pid => F.filter(f => f.parentId === pid);
  const pathText = fid => { const out = []; let f = F.find(x => x.id === fid); let g = 0; while (f && g++ < 6) { out.unshift(f.name); f = F.find(x => x.id === f.parentId); } return out.join(' > '); };
  return F.filter(f => !kids(f.id).length).map(f => pathText(f.id)).join(', ');
}
function defaultFolders() { return ['업무', '내 브랜딩', '개인'].map((n, i) => ({ id: 'top' + i, name: n, auto: false, parentId: null, createdAt: i })); }
/* 경로(names)에 해당하는 폴더를 찾거나 만든다. F를 직접 고치고 {id, changed}를 돌려준다 */
function ensurePath(F, names) {
  let pid = null, f = null, changed = false;
  for (const n of names) {
    f = F.find(x => (x.parentId ?? null) === pid && norm(x.name) === norm(n));
    if (!f) { f = { id: 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: n, auto: true, parentId: pid, createdAt: Date.now() }; F.push(f); changed = true; }
    pid = f.id;
  }
  return { id: f ? f.id : null, changed };
}

module.exports = { ts, fullDate, planChunks, parseLines, mergeChunks, looksLooped, STT_ASK, parseSum, sumSystem, sumUser, folderNames, defaultFolders, ensurePath };
