/* 시간이 모자랄 때: 저장하고 스스로 이어서 실행하는지 */
process.env.LISTEN_BUDGET_MS = '1';
const Module = require('module'), fs = require('fs'), path = require('path'), assert = require('assert');
const { execFileSync } = require('child_process'); const A = require('../audio');
const docs = new Map(), kicks = [];
const snap = p => ({ exists: docs.has(p), data: () => docs.has(p) ? JSON.parse(JSON.stringify(docs.get(p))) : undefined });
const write = (p, v, o) => docs.set(p, o && o.merge && docs.has(p) ? { ...docs.get(p), ...v } : JSON.parse(JSON.stringify(v)));
const db = { doc: p => ({ path: p, get: async () => snap(p), set: async (v, o) => write(p, v, o), delete: async () => docs.delete(p) }), runTransaction: async fn => fn({ get: async r => snap(r.path), set: (r, v, o) => write(r.path, v, o) }) };
let SRC; const h = {};
const fakes = { 'firebase-functions/v2/storage': { onObjectFinalized: (o, f) => (h.new = f), onObjectMetadataUpdated: (o, f) => (h.kick = f) }, 'firebase-functions/logger': { info() {}, warn() {}, error() {} }, 'firebase-admin/app': { initializeApp() {} }, 'firebase-admin/firestore': { getFirestore: () => db },
  'firebase-admin/storage': { getStorage: () => ({ bucket: () => ({ file: () => ({ download: async ({ destination }) => fs.copyFileSync(SRC, destination), setMetadata: async m => kicks.push(m.metadata.kick) }) }) }) },
  '@google/genai': { GoogleGenAI: class { constructor() { this.models = { generateContent: async () => { throw new Error('호출되면 안 됨'); } }; } } } };
const orig = Module._load; Module._load = function (r, ...a) { return fakes[r] || orig.call(this, r, ...a); };
(async () => {
  const tmp = fs.mkdtempSync('/tmp/listen-cont-'); SRC = path.join(tmp, 'in.mp3');
  execFileSync(A.FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=1500', '-b:a', '32k', SRC], { stdio: 'ignore' });
  docs.set('users/u/records/r', { j: JSON.stringify({ id: 'r', status: 'wait', srv: 1, segments: [] }), u: 1 });
  require('../index.js');
  const ev = m => ({ data: { name: 'users/u/audio/r', size: '9', generation: '1', metadata: m } });
  await h.new(ev({}));
  assert.equal(kicks.length, 1); assert.ok(kicks[0].startsWith('c:'));
  assert.equal(docs.get('users/u/jobs/r').lockAt, 0); assert.equal(docs.get('users/u/jobs/r').cont, 1);
  assert.equal(JSON.parse(docs.get('users/u/records/r').j).status, 'stt');
  await h.kick(ev({ kick: kicks[0] })); assert.equal(kicks.length, 2); assert.equal(docs.get('users/u/jobs/r').cont, 2);
  await h.kick(ev({ kick: kicks[0] })); assert.equal(kicks.length, 2, '같은 신호는 한 번만');
  for (let i = 0; i < 12 && JSON.parse(docs.get('users/u/records/r').j).status !== 'err'; i++) await h.kick(ev({ kick: kicks[kicks.length - 1] }));
  const r = JSON.parse(docs.get('users/u/records/r').j); assert.equal(r.status, 'err'); assert.ok(/너무 길어/.test(r.error)); assert.ok(kicks.length <= 11);
  console.log('이어서 실행 통과 — 신호', kicks.length, '회 뒤 멈춤:', r.error); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(0);
})().catch(e => { console.error('실패', e); process.exit(1); });
