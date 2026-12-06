/* 리슨 서버 — 녹음 파일을 가볍게 바꾸고 조각으로 자르기 (ffmpeg) */
const { spawn } = require('child_process');
const fs = require('fs');
const FFMPEG = require('@ffmpeg-installer/ffmpeg').path;

function run(args, timeoutMs = 400000) {
  return new Promise((res, rej) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-y', ...args]);
    let err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); rej(new Error('녹음 파일을 바꾸는 데 시간이 너무 오래 걸렸습니다.')); }, timeoutMs);
    p.stderr.on('data', d => { err += d; if (err.length > 200000) err = err.slice(-100000); });
    p.on('error', e => { clearTimeout(t); rej(e); });
    p.on('close', code => { clearTimeout(t); code === 0 ? res(err) : rej(new Error('ffmpeg ' + code + ': ' + err.split('\n').filter(Boolean).slice(-3).join(' / '))); });
  });
}

/* 어떤 형식이든 16kHz 모노 mp3로 바꾼다. 돌려주는 값은 길이(초) */
async function normalize(src, dst) {
  let log;
  try { log = await run(['-i', src, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', '-f', 'mp3', dst]); }
  catch (e) {
    if (/does not contain any stream|Invalid data|moov atom not found|Output file #0 does not contain/i.test(e.message)) throw new Error('녹음 파일을 읽지 못했습니다. 파일이 손상됐거나 소리가 없는 파일입니다.');
    throw e;
  }
  let dur = 0;
  for (const m of log.matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)) dur = +m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]);
  if (!dur) { const size = fs.statSync(dst).size; dur = size / 6000; } // 48kbps = 초당 6000바이트
  return dur;
}

/* 바꿔 둔 mp3에서 [start, start+len) 구간을 다시 인코딩 없이 잘라낸다 */
async function cut(src, dst, start, len) {
  await run(['-ss', String(start), '-t', String(len), '-i', src, '-c', 'copy', '-f', 'mp3', dst], 120000);
  return dst;
}

module.exports = { normalize, cut, FFMPEG };
