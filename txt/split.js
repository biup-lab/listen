/* 긴 녹음 파일을 디코딩 없이 조각으로 나눈다.
   폰 메모리에 파일 전체를 올리지 않고, 필요한 부분만 읽는다(file.slice).
   지원: m4a/mp4/3gp(MP4 계열), mp3, wav. 그 외는 통째로 한 조각. */
(function (g) {
  'use strict';
  const MAX_BYTES = 18 * 1024 * 1024; // 조각 최대 크기 (Groq 무료 한도 25MB보다 여유 있게)
  const MAX_SEC = 600;                // 조각 최대 길이 10분
  const WHOLE_LIMIT = 24 * 1024 * 1024;
  const OVERLAP_SEC = 4;              // 조각끼리 겹치는 길이(한쪽)

  const rd = (file, a, b) => file.slice(a, b).arrayBuffer().then(x => new Uint8Array(x));
  const str4 = (u8, o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  const u32 = (u8, o) => ((u8[o] << 24) | (u8[o + 1] << 16) | (u8[o + 2] << 8) | u8[o + 3]) >>> 0;
  const u64 = (u8, o) => u32(u8, o) * 4294967296 + u32(u8, o + 4);

  /* ---------- MP4 계열 ---------- */
  async function topBoxes(file) {
    const out = []; let off = 0; const size = file.size;
    while (off + 8 <= size) {
      const h = await rd(file, off, Math.min(size, off + 16));
      let len = u32(h, 0), hdr = 8; const type = str4(h, 4);
      if (len === 1) { if (h.length < 16) break; len = u64(h, 8); hdr = 16; }
      else if (len === 0) len = size - off;
      if (len < hdr) break;
      out.push({ type, off, len, hdr });
      off += len;
    }
    return out;
  }
  function kids(u8, start, end) {
    const out = []; let o = start;
    while (o + 8 <= end) {
      let len = u32(u8, o), hdr = 8; const type = str4(u8, o + 4);
      if (len === 1) { len = u64(u8, o + 8); hdr = 16; } else if (len === 0) len = end - o;
      if (len < hdr || o + len > end) break;
      out.push({ type, o, len, body: o + hdr, end: o + len });
      o += len;
    }
    return out;
  }
  const find = (u8, parent, type) => kids(u8, parent.body, parent.end).find(b => b.type === type);

  async function planMp4(file) {
    const tops = await topBoxes(file);
    const moovB = tops.find(b => b.type === 'moov');
    if (!moovB) throw new Error('NOMOOV');
    if (moovB.len > 200 * 1024 * 1024) throw new Error('MOOVBIG');
    const m = await rd(file, moovB.off, moovB.off + moovB.len);
    const moov = { body: moovB.hdr, end: m.length };
    let trak = null, mdia, hd;
    for (const t of kids(m, moov.body, moov.end).filter(b => b.type === 'trak')) {
      const md = find(m, t, 'mdia'); if (!md) continue;
      const h = find(m, md, 'hdlr'); if (!h) continue;
      if (str4(m, h.body + 8) === 'soun') { trak = t; mdia = md; hd = h; break; }
    }
    if (!trak) throw new Error('NOAUDIO');
    const mdhd = find(m, mdia, 'mdhd');
    const v = m[mdhd.body];
    const timescale = v === 1 ? u32(m, mdhd.body + 20) : u32(m, mdhd.body + 12);
    const minf = find(m, mdia, 'minf'); const stbl = find(m, minf, 'stbl');
    const stsd = find(m, stbl, 'stsd'), stts = find(m, stbl, 'stts'), stsc = find(m, stbl, 'stsc'),
      stsz = find(m, stbl, 'stsz'), stco = find(m, stbl, 'stco'), co64 = find(m, stbl, 'co64');
    if (!stsd || !stts || !stsc || !stsz || !(stco || co64)) throw new Error('NOTABLE');
    const stsdRaw = m.slice(stsd.o, stsd.end);

    const fixed = u32(m, stsz.body + 4), n = u32(m, stsz.body + 8);
    if (!n) throw new Error('NOSAMPLES');
    const sizes = new Uint32Array(n);
    if (fixed) sizes.fill(fixed); else for (let i = 0; i < n; i++) sizes[i] = u32(m, stsz.body + 12 + i * 4);

    const durs = new Uint32Array(n);
    { const c = u32(m, stts.body + 4); let s = 0;
      for (let i = 0; i < c && s < n; i++) { const cnt = u32(m, stts.body + 8 + i * 8), d = u32(m, stts.body + 12 + i * 8); for (let k = 0; k < cnt && s < n; k++) durs[s++] = d; }
      if (s < n) { const d = s ? durs[s - 1] : 1024; while (s < n) durs[s++] = d; } }

    const nch = u32(m, (stco || co64).body + 4);
    const choff = new Float64Array(nch);
    for (let i = 0; i < nch; i++) choff[i] = stco ? u32(m, stco.body + 8 + i * 4) : u64(m, co64.body + 8 + i * 8);
    const offs = new Float64Array(n);
    { const c = u32(m, stsc.body + 4); let s = 0;
      for (let i = 0; i < c && s < n; i++) {
        const first = u32(m, stsc.body + 8 + i * 12), spc = u32(m, stsc.body + 12 + i * 12);
        const next = i + 1 < c ? u32(m, stsc.body + 8 + (i + 1) * 12) : nch + 1;
        for (let ch = first; ch < next && ch <= nch && s < n; ch++) {
          let o = choff[ch - 1];
          for (let k = 0; k < spc && s < n; k++) { offs[s] = o; o += sizes[s]; s++; }
        }
      }
      if (s < n) throw new Error('BADTABLE'); }
    for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 50))) if (offs[i] + sizes[i] > file.size) throw new Error('TRUNCATED');
    if (offs[n - 1] + sizes[n - 1] > file.size) throw new Error('TRUNCATED');

    // 조각 경계 정하기
    const parts = []; let a = 0, bytes = 0, ticks = 0, t0 = 0;
    const maxTicks = MAX_SEC * timescale;
    for (let i = 0; i < n; i++) {
      if (i > a && (bytes + sizes[i] > MAX_BYTES || ticks + durs[i] > maxTicks)) {
        parts.push({ a, b: i, t0: t0 / timescale, dur: ticks / timescale }); t0 += ticks; a = i; bytes = 0; ticks = 0;
      }
      bytes += sizes[i]; ticks += durs[i];
    }
    parts.push({ a, b: n, t0: t0 / timescale, dur: ticks / timescale });
    const total = (t0 + ticks) / timescale;
    // 끝에 남은 자투리(15초 미만)는 앞 조각에 붙인다
    if (parts.length > 1 && parts[parts.length - 1].dur < 15) { const last = parts.pop(), prev = parts[parts.length - 1]; prev.b = last.b; prev.dur += last.dur; }
    // 조각끼리 앞뒤로 몇 초씩 겹치게 한다 (자른 자리에서 단어가 갈리지 않도록)
    const ovTicks = OVERLAP_SEC * timescale;
    parts.forEach((p, idx) => {
      p.cs = p.t0; p.ce = p.t0 + p.dur; let a2 = p.a, b2 = p.b, back = 0, fwd = 0;
      if (idx > 0) while (a2 > 0 && back < ovTicks) { a2--; back += durs[a2]; }
      if (idx < parts.length - 1) while (b2 < n && fwd < ovTicks) { fwd += durs[b2]; b2++; }
      p.a2 = a2; p.b2 = b2; p.at = p.t0 - back / timescale; p.len = p.dur + (back + fwd) / timescale;
    });
    return {
      kind: 'mp4', duration: total,
      parts: parts.map((p, idx) => ({
        index: idx, t0: p.at, dur: p.len, cs: p.cs, ce: p.ce, name: 'part' + (idx + 1) + '.m4a',
        blob: () => buildM4a(file, stsdRaw, timescale, sizes, durs, offs, p.a2, p.b2)
      }))
    };
  }

  function be32(v) { return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; }
  function cat(arrs) { let n = 0; for (const a of arrs) n += a.length; const o = new Uint8Array(n); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; }
  function box(type, ...payload) {
    const body = cat(payload.map(p => p instanceof Uint8Array ? p : Uint8Array.from(p)));
    const o = new Uint8Array(8 + body.length); o.set(be32(8 + body.length), 0);
    for (let i = 0; i < 4; i++) o[4 + i] = type.charCodeAt(i);
    o.set(body, 8); return o;
  }
  const zeros = n => new Uint8Array(n);
  const MATRIX = [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0];

  function buildM4a(file, stsdRaw, timescale, sizes, durs, offs, a, b) {
    const n = b - a; let ticks = 0, bytes = 0;
    // stts 런렝스
    const runs = []; let rc = 0, rd_ = durs[a];
    for (let i = a; i < b; i++) { ticks += durs[i]; bytes += sizes[i]; if (durs[i] === rd_) rc++; else { runs.push(rc, rd_); rc = 1; rd_ = durs[i]; } }
    runs.push(rc, rd_);
    const sttsP = new Uint8Array(8 + runs.length * 4); sttsP.set(be32(runs.length / 2), 4);
    for (let i = 0; i < runs.length; i++) sttsP.set(be32(runs[i]), 8 + i * 4);
    const stszP = new Uint8Array(12 + n * 4); stszP.set(be32(n), 8);
    for (let i = 0; i < n; i++) stszP.set(be32(sizes[a + i]), 12 + i * 4);
    const stscP = [0, 0, 0, 0, ...be32(1), ...be32(1), ...be32(n), ...be32(1)];
    const ftyp = box('ftyp', [0x4D, 0x34, 0x41, 0x20], be32(0), [0x4D, 0x34, 0x41, 0x20, 0x69, 0x73, 0x6F, 0x6D, 0x6D, 0x70, 0x34, 0x32]);
    const mk = (dataOff) => {
      const stbl = box('stbl', stsdRaw, box('stts', sttsP), box('stsc', stscP), box('stsz', stszP), box('stco', [0, 0, 0, 0], be32(1), be32(dataOff)));
      const minf = box('minf', box('smhd', zeros(8)), box('dinf', box('dref', [0, 0, 0, 0], be32(1), box('url ', [0, 0, 0, 1]))), stbl);
      const mdia = box('mdia',
        box('mdhd', zeros(12), be32(timescale), be32(ticks), [0x55, 0xC4, 0, 0]),
        box('hdlr', zeros(8), [0x73, 0x6F, 0x75, 0x6E], zeros(12), [0x53, 0x6F, 0x75, 0x6E, 0x64, 0]),
        minf);
      const trak = box('trak',
        box('tkhd', [0, 0, 0, 7], zeros(8), be32(1), zeros(4), be32(ticks), zeros(8), [0, 0, 0, 0, 1, 0, 0, 0], MATRIX, zeros(8)),
        mdia);
      return box('moov',
        box('mvhd', zeros(12), be32(timescale), be32(ticks), [0, 1, 0, 0, 1, 0], zeros(10), MATRIX, zeros(24), be32(2)),
        trak);
    };
    const probe = mk(0);
    const dataOff = ftyp.length + probe.length + 8;
    const moov = mk(dataOff);
    const mdatHdr = Uint8Array.from([...be32(8 + bytes), 0x6D, 0x64, 0x61, 0x74]);
    // 이어진 샘플은 한 번에 잘라 붙인다 (메모리 복사 없음)
    const pieces = [ftyp, moov, mdatHdr]; let s = offs[a], e = offs[a] + sizes[a];
    for (let i = a + 1; i < b; i++) {
      if (offs[i] === e) e += sizes[i]; else { pieces.push(file.slice(s, e)); s = offs[i]; e = s + sizes[i]; }
    }
    pieces.push(file.slice(s, e));
    return new Blob(pieces, { type: 'audio/mp4' });
  }

  /* ---------- MP3 ---------- */
  const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  function mp3hdr(u8, o) {
    if (o + 4 > u8.length || u8[o] !== 0xFF || (u8[o + 1] & 0xE0) !== 0xE0) return null;
    const ver = (u8[o + 1] >> 3) & 3, layer = (u8[o + 1] >> 1) & 3, bri = u8[o + 2] >> 4, sri = (u8[o + 2] >> 2) & 3, pad = (u8[o + 2] >> 1) & 1;
    if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) return null;
    const sr = [44100, 48000, 32000][sri] / (ver === 3 ? 1 : ver === 2 ? 2 : 4);
    const br = (ver === 3 ? BR1 : BR2)[bri] * 1000;
    const len = Math.floor((ver === 3 ? 144 : 72) * br / sr) + pad;
    return { len, sr, br, ver, sri };
  }
  async function mp3sync(file, from) {
    const u8 = await rd(file, from, Math.min(file.size, from + 65536));
    for (let o = 0; o + 4 < u8.length; o++) {
      const h = mp3hdr(u8, o); if (!h) continue;
      const h2 = mp3hdr(u8, o + h.len); if (!h2 || h2.sr !== h.sr) continue;
      const h3 = mp3hdr(u8, o + h.len + h2.len); if (o + h.len + h2.len + 4 <= u8.length && (!h3 || h3.sr !== h.sr)) continue;
      return { off: from + o, h };
    }
    return null;
  }
  async function planMp3(file, durHint) {
    let start = 0; const head = await rd(file, 0, 10);
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) start = 10 + ((head[6] & 127) << 21 | (head[7] & 127) << 14 | (head[8] & 127) << 7 | (head[9] & 127));
    let first = await mp3sync(file, start); if (!first) throw new Error('NOSYNC');
    { // 첫 프레임이 길이 정보(Xing/Info)면 건너뛴다
      const f0 = await rd(file, first.off, first.off + Math.min(first.h.len, 200)); let tag = false;
      for (let i = 4; i + 4 <= f0.length; i++) { const t = str4(f0, i); if (t === 'Xing' || t === 'Info') { tag = true; break; } }
      if (tag) first = { off: first.off + first.h.len, h: first.h };
    }
    const audioBytes = file.size - first.off;
    const duration = durHint > 0 ? durHint : audioBytes * 8 / first.h.br;
    const bps = audioBytes / duration;
    const step = Math.min(MAX_BYTES, Math.floor(bps * MAX_SEC));
    const cuts = [first.off];
    for (let p = first.off + step; p < file.size - 4096; p += step) { const s = await mp3sync(file, p); if (!s || s.off <= cuts[cuts.length - 1]) break; cuts.push(s.off); p = s.off; }
    cuts.push(file.size);
    return {
      kind: 'mp3', duration,
      parts: cuts.slice(0, -1).map((c, i) => ({ index: i, t0: (c - first.off) / bps, dur: (cuts[i + 1] - c) / bps, name: 'part' + (i + 1) + '.mp3', blob: () => file.slice(c, cuts[i + 1], 'audio/mpeg') }))
    };
  }

  /* ---------- WAV ---------- */
  async function planWav(file) {
    const h = await rd(file, 0, Math.min(file.size, 1 << 16));
    if (str4(h, 0) !== 'RIFF' || str4(h, 8) !== 'WAVE') throw new Error('NOWAV');
    const le32 = o => (h[o] | h[o + 1] << 8 | h[o + 2] << 16 | h[o + 3] << 24) >>> 0, le16 = o => h[o] | h[o + 1] << 8;
    let o = 12, fmt = null, dataOff = 0, dataLen = 0;
    while (o + 8 <= h.length) { const id = str4(h, o), len = le32(o + 4); if (id === 'fmt ') fmt = h.slice(o + 8, o + 8 + len); if (id === 'data') { dataOff = o + 8; dataLen = Math.min(len, file.size - dataOff); break; } o += 8 + len + (len & 1); }
    if (!fmt || !dataOff) throw new Error('NOWAV');
    const align = fmt[12] | fmt[13] << 8, byteRate = (fmt[8] | fmt[9] << 8 | fmt[10] << 16 | fmt[11] << 24) >>> 0;
    if (!align || !byteRate) throw new Error('NOWAV');
    let step = Math.min(MAX_BYTES, byteRate * MAX_SEC); step -= step % align;
    const parts = [];
    for (let p = 0, i = 0; p < dataLen; p += step, i++) {
      const len = Math.min(step, dataLen - p), at = p;
      parts.push({ index: i, t0: p / byteRate, dur: len / byteRate, name: 'part' + (i + 1) + '.wav', blob: () => {
        const hd = new Uint8Array(28 + fmt.length); const dv = new DataView(hd.buffer);
        hd.set([82, 73, 70, 70], 0); dv.setUint32(4, 20 + fmt.length + len, true); hd.set([87, 65, 86, 69, 102, 109, 116, 32], 8); dv.setUint32(16, fmt.length, true); hd.set(fmt, 20);
        hd.set([100, 97, 116, 97], 20 + fmt.length); dv.setUint32(24 + fmt.length, len, true);
        return new Blob([hd, file.slice(dataOff + at, dataOff + at + len)], { type: 'audio/wav' });
      } });
    }
    return { kind: 'wav', duration: dataLen / byteRate, parts };
  }

  /* ---------- 입구 ---------- */
  async function plan(file, durHint) {
    const head = await rd(file, 0, Math.min(file.size, 16));
    const ext = (file.name || '').toLowerCase().split('.').pop();
    const tried = [];
    const whole = (why) => {
      if (file.size > WHOLE_LIMIT) { const e = new Error('UNSUPPORTED'); e.detail = why; e.ext = ext; throw e; }
      return { kind: 'whole', duration: durHint || 0, note: why, parts: [{ index: 0, t0: 0, dur: durHint || 0, name: 'audio.' + (ext || 'm4a'), blob: () => file }] };
    };
    try {
      if (head.length >= 12 && str4(head, 4) === 'ftyp') return await planMp4(file);
      if (str4(head, 0) === 'RIFF') return await planWav(file);
      if ((head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) || (head[0] === 0xFF && (head[1] & 0xE0) === 0xE0 && ext !== 'aac')) return await planMp3(file, durHint);
      if (['m4a', 'mp4', '3gp', 'mov', '3ga'].includes(ext)) return await planMp4(file);
    } catch (e) { tried.push(e.message); }
    return whole(tried.join(',') || 'format');
  }

  g.BTSplit = { plan, MAX_BYTES, MAX_SEC };
})(typeof globalThis !== 'undefined' ? globalThis : this);
