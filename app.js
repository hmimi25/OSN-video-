'use strict';
/* OSN Video Studio: cuts photos/videos on the beat of a song, adds transitions + filters, records the result in the browser. */
const $ = (s, r = document) => r.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function banner(msg, kind) {
  const h = $('#osnBanner'); if (!h) return;
  const p = document.createElement('p'); p.className = kind || 'error'; p.textContent = msg;
  const x = document.createElement('button'); x.textContent = '×'; x.onclick = () => p.remove();
  p.append(x); h.append(p);
  if (kind !== 'error') setTimeout(() => p.remove(), 9000);
}
window.addEventListener('error', e => banner('خطأ: ' + (e.message || e.error)));
window.addEventListener('unhandledrejection', e => banner('خطأ: ' + ((e.reason && e.reason.message) || e.reason)));

/* ---------- filters (GPU canvas filter + tint + vignette, cheap enough for live video) ---------- */
const FILTERS = {
  none:   { n: 'بدون', css: '' },
  osn:    { n: 'OSN كلاسيك', css: 'saturate(1.25) contrast(1.1)', vig: .25 },
  stadium:{ n: 'إضاءة الملعب', css: 'brightness(1.05) contrast(1.2) saturate(1.4)', vig: .3 },
  warm:   { n: 'سينمائي دافئ', css: 'sepia(.2) contrast(1.1) saturate(1.1)', tint: ['#ff9a3c', 'soft-light', .35], vig: .35 },
  teal:   { n: 'تيل وبرتقالي', css: 'contrast(1.15) saturate(1.25)', tint: ['#0a6a7a', 'overlay', .3], vig: .3 },
  bw:     { n: 'أبيض وأسود', css: 'grayscale(1) contrast(1.35)', vig: .4 },
  night:  { n: 'ليلي بارد', css: 'brightness(.95) saturate(1.1) hue-rotate(-10deg)', tint: ['#1d4ed8', 'soft-light', .3], vig: .4 },
  film:   { n: 'فيلم قديم', css: 'sepia(.45) contrast(.95) brightness(1.05) saturate(.85)', vig: .45 },
  neon:   { n: 'نيون', css: 'saturate(1.8) contrast(1.2)', tint: ['#d000ff', 'soft-light', .35], vig: .3 },
  grass:  { n: 'عشب حيوي', css: 'saturate(1.5) hue-rotate(8deg) contrast(1.1)', vig: .25 },
  bright: { n: 'مضيء', css: 'brightness(1.15) contrast(1.05) saturate(1.1)' },
  matte:  { n: 'باهت عصري', css: 'contrast(.9) saturate(.8) brightness(1.1)', tint: ['#335577', 'soft-light', .15] },
  sunset: { n: 'غروب', css: 'sepia(.25) saturate(1.5) contrast(1.1)', tint: ['#ff5a1f', 'soft-light', .35], vig: .3 },
  gold:   { n: 'ذهبي', css: 'sepia(.4) saturate(1.4) contrast(1.15)', tint: ['#ffd24a', 'soft-light', .3], vig: .35 },
  ice:    { n: 'جليد', css: 'brightness(1.05) saturate(.9) hue-rotate(15deg)', tint: ['#7fd4ff', 'soft-light', .3] }
};
const HAS_CTX_FILTER = 'filter' in CanvasRenderingContext2D.prototype;
const REC_LAT = 0.09;    // measured: MediaRecorder muxes video ~60-90 ms later than the audio, so draw slightly ahead when recording
const VIEW_LAT = 0.03;   // live preview: a frame is on screen ~30 ms after it is drawn

const st = { clips: [], music: null, filter: 'osn', running: null, actx: null };
const cv = $('#stage'), ctx = cv.getContext('2d');
const logoImg = new Image(); logoImg.src = 'crest.png';

/* ---------- audio analysis: tempo, beat grid, bars, energy ---------- */
async function analyse(buf) {
  const sr = buf.sampleRate, n = buf.length, ch = buf.numberOfChannels, mono = new Float32Array(n);
  for (let c = 0; c < ch; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i] / ch; }
  const hop = 256, frames = Math.floor(n / hop), fps = sr / hop;
  const eLow = new Float32Array(frames), env = new Float32Array(frames), eFull = new Float32Array(frames);
  let lp = 0; const a = 0.06;                        // one-pole low-pass (~400 Hz): kick drum and bass
  for (let f = 0; f < frames; f++) {
    let s = 0, s2 = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) { lp += a * (mono[i] - lp); s += lp * lp; s2 += mono[i] * mono[i]; }
    eLow[f] = Math.log(1 + 1000 * Math.sqrt(s / hop));
    env[f] = Math.sqrt(s2 / hop); eFull[f] = Math.log(1 + 1000 * env[f]);
    if ((f & 8191) === 0) await sleep(0);
  }
  const flux = new Float32Array(frames), fluxLow = new Float32Array(frames);
  for (let f = 1; f < frames; f++) {
    fluxLow[f] = Math.max(0, eLow[f] - eLow[f - 1]);
    flux[f] = fluxLow[f] + 0.4 * Math.max(0, eFull[f] - eFull[f - 1]);
  }
  // 1) rough tempo: autocorrelation of the onset curve, 70-170 BPM
  const lim = Math.min(frames, Math.round(fps * 90)), lo = Math.round(fps * 60 / 170), hi = Math.round(fps * 60 / 70);
  let best = 0, P0 = Math.round(fps * 60 / 120);
  for (let lag = lo; lag <= hi; lag++) {
    let s = 0; for (let i = lag; i < lim; i++) s += flux[i] * flux[i - lag];
    const bpm = 60 * fps / lag; if (bpm >= 85 && bpm <= 150) s *= 1.1;
    if (s > best) { best = s; P0 = lag; }
    if ((lag & 15) === 0) await sleep(0);
  }
  // 2) fine tempo + phase: comb filter over fractional periods (avoids drift over a long clip)
  const bpm0 = 60 * fps / P0, lim2 = Math.min(frames, Math.round(fps * 120));
  const at = x => { const i = Math.round(x); if (i < 1 || i >= lim2 - 1) return 0; return flux[i] + 0.5 * (flux[i - 1] + flux[i + 1]); };
  let bs = -1, bPf = P0, bo = 0;
  for (let bpm = bpm0 * 0.965; bpm <= bpm0 * 1.035; bpm += 0.05) {
    const Pf = 60 * fps / bpm;
    for (let o = 0; o < Pf; o += 1) { let s = 0; for (let x = o; x < lim2; x += Pf) s += at(x); if (s > bs) { bs = s; bPf = Pf; bo = o; } }
    await sleep(0);
  }
  const period = bPf / fps, phase = bo / fps;
  // 3) real onset peaks (alternative mode)
  const peaks = [], w = Math.round(fps * 0.5);
  for (let f = 2; f < frames - 2; f++) {
    if (flux[f] < flux[f - 1] || flux[f] < flux[f + 1]) continue;
    let m = 0, c = 0; for (let j = Math.max(0, f - w); j < Math.min(frames, f + w); j++) { m += flux[j]; c++; }
    if (flux[f] > 1.6 * m / c + 0.02 && (!peaks.length || f / fps - peaks[peaks.length - 1] > 0.25)) peaks.push(f / fps);
  }
  return { bpm: 60 / period, period, phase, peaks, fps, flux, fluxLow, env, duration: buf.duration };
}

async function loadMusic(file) {
  $('#musicName').textContent = file.name; $('#info').textContent = 'جاري تحليل الإيقاع…';
  try {
    st.actx = st.actx || new (window.AudioContext || window.webkitAudioContext)();
    const buf = await st.actx.decodeAudioData(await file.arrayBuffer());
    const an = await analyse(buf);
    st.music = { buf, ...an, name: file.name };
    $('#info').textContent = `✓ المدة ${Math.round(buf.duration)} ث · الإيقاع ${an.bpm.toFixed(1)} ضربة/دقيقة`;
    const s = $('#start'); s.max = Math.max(0, Math.floor(buf.duration - 5)); s.value = 0; syncOut(); $('#musicOpts').hidden = false;
    refreshButtons(); drawFirst(); drawWave();
  } catch (e) {
    st.music = null; $('#info').textContent = '';
    banner('تعذّر قراءة الأغنية: ' + (e.message || e) + '. جرّب ملف mp3 أو m4a، أو فيديو يحتوي الأغنية.', 'warn');
  }
}

/* ---------- beats + timeline ---------- */
function beatList(m, mult) {
  const fx = t => { const i = Math.round(t * m.fps); return (i > 0 && i < m.flux.length - 1) ? m.fluxLow[i] + 0.5 * (m.fluxLow[i - 1] + m.fluxLow[i + 1]) : 0; };
  let times = [];
  if ($('#mode').value === 'peaks') times = m.peaks.slice();
  else {
    const per = m.period / mult; let ph = m.phase;
    if (mult < 1) {                                   // half speed: keep the stronger of the two phases
      let bs = -1; for (let j = 0; j < Math.round(1 / mult); j++) { const p = m.phase + j * m.period; let s = 0; for (let t = p; t < Math.min(m.duration, 90); t += per) s += fx(t); if (s > bs) { bs = s; ph = p; } }
    }
    ph = ((ph % per) + per) % per;
    for (let t = ph; t < m.duration; t += per) times.push(t);
  }
  // loudness per beat (0..1.2) and bar position
  const per = times.length > 1 ? (times[times.length - 1] - times[0]) / (times.length - 1) : m.period, raw = [];
  times.forEach(t => { const a = Math.floor(t * m.fps), b = Math.min(m.env.length, Math.floor((t + per) * m.fps)); let s = 0, c = 0; for (let i = a; i < b; i++) { s += m.env[i]; c++; } raw.push(c ? s / c : 0); });
  const sorted = raw.slice().sort((x, y) => x - y), ref = sorted[Math.floor(sorted.length * 0.9)] || 1;
  let dbest = 0, ds = -1;
  for (let d = 0; d < 4; d++) { let s = 0; times.forEach((t, k) => { if (k % 4 === d) s += fx(t); }); if (s > ds) { ds = s; dbest = d; } }
  return times.map((t, k) => ({ t, e: Math.min(1.2, raw[k] / ref), down: k % 4 === dbest }));
}

function plan() {
  const m = st.music, mult = +$('#tempo').value || 1, all = beatList(m, mult);
  let S = +$('#start').value;
  if (all.length) { let bi = 0; for (let i = 0; i < all.length; i++) if (Math.abs(all[i].t - S) < Math.abs(all[bi].t - S)) bi = i; S = all[bi].t; } // start exactly on a beat
  const len = Math.max(3, Math.min(+$('#len').value, m.duration - S)), end = S + len, every = $('#every').value;
  const win = all.filter(b => b.t >= S - 1e-6 && b.t < end - 0.3);
  const cuts = [], beats = [];
  let since = 99, smooth = 0.6;
  win.forEach((b, i) => {
    smooth = smooth * 0.7 + b.e * 0.3;
    let cut = false;
    if (i === 0) cut = true;
    else if (every === 'smart') {
      const need = smooth > 0.85 ? 1 : smooth > 0.55 ? 2 : 4;   // louder part of the song = faster cutting
      cut = since >= need && (need < 4 || b.down || since >= 4) && (b.down || since >= 2 || need === 1);
      if (need === 1 && since < 1) cut = false;
    } else cut = since >= +every;
    if (cut && b.t - (cuts.length ? cuts[cuts.length - 1] + S : S) < 0.3 && i) cut = false;
    since = cut ? 1 : since + 1;
    beats.push({ t: b.t - S, e: b.e, cut });
    if (cut) cuts.push(b.t - S);
  });
  if (!cuts.length) cuts.push(0);
  cuts.push(len);
  const order = st.clips.map((_, i) => i);
  if ($('#shuffle').checked) for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  const used = st.clips.map(() => 0), segs = [], T = $('#trans').value, mixSeq = ['punch', 'slide', 'punch', 'dip', 'punch', 'slide'];
  for (let i = 0; i < cuts.length - 1; i++) {
    const ci = order[i % order.length], c = st.clips[ci], d = cuts[i + 1] - cuts[i];
    let src = 0;
    if (c.type === 'video' && c.dur > d + 0.2) { src = used[ci]; if (src + d > c.dur - 0.1) src = 0; used[ci] = src + d; }
    segs.push({ a: cuts[i], b: cuts[i + 1], clip: c, src, prepped: false, tr: T === 'mix' ? mixSeq[i % mixSeq.length] : T, dir: i % 2 ? -1 : 1 });
  }
  return { S, T: len, segs, beats };
}

/* ---------- drawing ---------- */
function drawMedia(media, mw, mh, W, H, zoom) {
  const sc = Math.max(W / mw, H / mh) * zoom, dw = mw * sc, dh = mh * sc;
  ctx.drawImage(media, (W - dw) / 2, (H - dh) / 2, dw, dh);
}
function paint(c, W, H, zoom, kb, dx, spec, k) {
  if (c.type === 'video' && c.el.readyState < 2) return;
  const useF = HAS_CTX_FILTER && spec.css && k > 0;
  ctx.save(); ctx.translate(W / 2 + dx, H / 2); ctx.scale(zoom, zoom); ctx.translate(-W / 2, -H / 2);
  try {
    if (!useF || k < 1) drawMedia(c.el, c.w, c.h, W, H, kb);          // unfiltered base (blended when intensity < 100)
    if (useF) { ctx.filter = spec.css; ctx.globalAlpha = k; drawMedia(c.el, c.w, c.h, W, H, kb); ctx.filter = 'none'; ctx.globalAlpha = 1; }
  } catch (e) { /* not ready yet */ }
  ctx.restore();
}
function drawFx(W, H, k) {
  const spec = FILTERS[st.filter] || FILTERS.none;
  if (spec.tint) { ctx.save(); ctx.globalCompositeOperation = spec.tint[1]; ctx.globalAlpha = spec.tint[2] * k; ctx.fillStyle = spec.tint[0]; ctx.fillRect(0, 0, W, H); ctx.restore(); }
  if (spec.vig) {
    const gr = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * .35, W / 2, H / 2, Math.max(W, H) * .75);
    gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, `rgba(0,0,0,${spec.vig * k})`);
    ctx.fillStyle = gr; ctx.fillRect(0, 0, W, H);
  }
}
const TR = 0.2;
function drawFrame(pl, t) {                      // t = time inside the video (already shifted by the sync offset)
  const W = cv.width, H = cv.height, k = +$('#vint').value / 100, spec = FILTERS[st.filter] || FILTERS.none;
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none'; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  let si = pl.segs.findIndex(s => t >= s.a && t < s.b); if (si < 0) si = t < 0 ? 0 : pl.segs.length - 1;
  const seg = pl.segs[si], dt = Math.max(0, t - seg.a), segLen = seg.b - seg.a, c = seg.clip, pulseOn = $('#pulse').checked;
  // beat pulse: every beat gives a small zoom punch, cuts a bigger one
  let zoom = 1;
  if (pulseOn && pl.beats.length) {
    let b = null; for (let i = pl.beats.length - 1; i >= 0; i--) if (pl.beats[i].t <= t) { b = pl.beats[i]; break; }
    if (b) { const d = Math.max(0, 1 - (t - b.t) / 0.22); zoom += (b.cut ? 0.05 : 0.022) * (0.55 + 0.45 * Math.min(1, b.e)) * d * d; }
  }
  const kb = c.type === 'image' ? 1 + 0.1 * Math.min(1, dt / Math.max(segLen, .5)) : 1.0;
  let dx = 0, flash = 0, flashC = '#fff', under = null;
  if (si > 0 && dt < TR && seg.tr !== 'none') {
    const p = dt / TR, e = 1 - Math.pow(1 - p, 3);
    if (seg.tr === 'punch') { zoom *= 1 + 0.18 * (1 - e); flash = 0.3 * (1 - p); }
    else if (seg.tr === 'slide') { dx = seg.dir * W * 0.55 * (1 - e); under = pl.segs[si - 1].clip; zoom *= 1.03; }
    else if (seg.tr === 'dip') { flash = 0.75 * (1 - p); zoom *= 1 + 0.06 * (1 - e); }
  }
  if (under) paint(under, W, H, 1, 1, 0, spec, k);
  if (dx) { ctx.save(); ctx.globalAlpha = 0.35; paint(c, W, H, zoom, kb, dx * 1.25, spec, k); ctx.restore(); }  // motion ghost
  paint(c, W, H, zoom, kb, dx, spec, k);
  drawFx(W, H, k);
  if (flash > 0) { ctx.globalAlpha = flash; ctx.fillStyle = flashC; ctx.fillRect(0, 0, W, H); ctx.globalAlpha = 1; }
  // overlays
  const ok = logoImg.complete && logoImg.naturalWidth;
  if ($('#logo').checked && ok) { const lw = W * 0.18, lh = lw * logoImg.naturalHeight / logoImg.naturalWidth; ctx.globalAlpha = .92; ctx.drawImage(logoImg, W * 0.04, H * 0.035, lw, lh); ctx.globalAlpha = 1; }
  const title = $('#title').value.trim();
  if (title && t < 3) {
    const a = Math.max(0, Math.min(1, t / .4, (3 - t) / .5)); ctx.globalAlpha = a;
    ctx.font = `900 ${Math.round(W * 0.075)}px Cairo, Anton, sans-serif`; ctx.textAlign = 'center'; ctx.fillStyle = '#fff'; ctx.shadowColor = '#000c'; ctx.shadowBlur = 14;
    ctx.fillText(title, W / 2, H * 0.82, W * 0.9); ctx.shadowBlur = 0; ctx.globalAlpha = 1;
  }
  if (t < 0.3) { ctx.globalAlpha = 1 - Math.max(0, t) / 0.3; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); ctx.globalAlpha = 1; }   // fade in
  const endLen = 1.6;
  if ($('#endcard').checked && t > pl.T - endLen) {
    const a = Math.min(1, (t - (pl.T - endLen)) / .6);
    ctx.globalAlpha = a * .9; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); ctx.globalAlpha = a;
    if (ok) {
      const lw = W * 0.42, lh = lw * logoImg.naturalHeight / logoImg.naturalWidth;
      ctx.drawImage(logoImg, (W - lw) / 2, H * 0.34, lw, lh);
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.font = `900 ${Math.round(W * 0.06)}px Anton, Cairo, sans-serif`;
      ctx.fillText('OLYMPIC SPORTS NEDROMA', W / 2, H * 0.34 + lh + W * 0.1, W * 0.9);
    }
    ctx.globalAlpha = 1;
  }
  return si;
}
function drawFirst() {
  if (!st.clips.length) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cv.width, cv.height); return; }
  const c = st.clips[0], pl = { T: 1e9, segs: [{ a: 0, b: 1e9, clip: c, src: 0, tr: 'none' }], beats: [] };
  if (c.type === 'video') {
    const tg = Math.min(0.1, c.dur / 2);
    if (Math.abs(c.el.currentTime - tg) > 0.05) { c.el.addEventListener('seeked', () => { if (!st.running) drawFirst(); }, { once: true }); try { c.el.currentTime = tg; } catch (e) {} }
  }
  drawFrame(pl, 0.5);
}

/* ---------- playback / recording ---------- */
function setRes() { const h = +$('#res').value; cv.height = h; cv.width = Math.round(h * 9 / 16); }
function pickMime() {
  const c = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return c.find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}
async function run(record) {
  if (st.running) return;
  if (!st.music) { banner('اختر الأغنية أولًا.', 'warn'); return; }
  if (!st.clips.length) { banner('اختر فيديوهات أو صورًا أولًا.', 'warn'); return; }
  setRes();
  const pl = plan(), actx = st.actx; await actx.resume();
  const job = { stop: false }; st.running = job; refreshButtons();
  const src = actx.createBufferSource(); src.buffer = st.music.buf;
  const gain = actx.createGain(); src.connect(gain);
  let rec = null, chunks = [], mime = '';
  if (record) {
    const dest = actx.createMediaStreamDestination(); gain.connect(dest);
    const stream = cv.captureStream(30); dest.stream.getAudioTracks().forEach(tr => stream.addTrack(tr));
    mime = pickMime();
    rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 7e6, audioBitsPerSecond: 192e3 } : undefined);
    rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.start(500);
  } else gain.connect(actx.destination);
  let wake = null; try { wake = await navigator.wakeLock.request('screen'); } catch (e) {}
  const outLat = record ? 0 : (actx.outputLatency || actx.baseLatency || 0);   // speakers play the sound a bit late: delay the picture to match
  const lat = (record ? REC_LAT : VIEW_LAT - outLat) + (+$('#sync').value) / 1000;
  const t0 = actx.currentTime + 0.3;
  gain.gain.setValueAtTime(0, t0); gain.gain.linearRampToValueAtTime(1, t0 + 0.04);
  gain.gain.setValueAtTime(1, t0 + pl.T - 1.2); gain.gain.linearRampToValueAtTime(0, t0 + pl.T);
  src.start(t0, pl.S, pl.T + 0.1);
  let cur = -1, pendingPause = null;
  $('#stop').hidden = false; $('#play').hidden = true; if (record) $('#export').classList.add('busy'); buzz(15);
  if (record) $('#result').hidden = true;
  $('#barFill').style.width = '0';
  await new Promise(resolve => {
    const tick = () => {
      if (job.stop) return resolve();
      const t = actx.currentTime - t0;
      if (t >= pl.T) return resolve();
      const tv = Math.max(0, t + lat), si = drawFrame(pl, tv), seg = pl.segs[si];
      if (si !== cur) {
        if (pendingPause) { pendingPause.clip.el.pause(); pendingPause = null; }
        if (cur >= 0 && pl.segs[cur].clip.type === 'video' && pl.segs[cur].clip !== seg.clip) pendingPause = { clip: pl.segs[cur].clip, at: tv + 0.25 };
        cur = si;
        if (seg.clip.type === 'video') { const v = seg.clip.el; if (!seg.prepped) { try { v.currentTime = seg.src; } catch (e) {} } v.play().catch(() => {}); }
      }
      if (pendingPause && tv > pendingPause.at) { pendingPause.clip.el.pause(); pendingPause = null; }
      const nx = pl.segs[si + 1];
      if (nx && !nx.prepped && nx.clip.type === 'video' && nx.clip !== seg.clip && tv > seg.b - 0.7) { nx.prepped = true; try { nx.clip.el.currentTime = nx.src; } catch (e) {} }
      const pct = Math.max(0, t) / pl.T * 100;
      $('#barFill').style.width = pct + '%';
      if (record) { const eb = $('#export'); eb.style.setProperty('--p', pct + '%'); eb.querySelector('.lbl').textContent = `جاري التسجيل… ${Math.round(pct)}%`; }
      $('#status').textContent = (record ? 'جاري صنع الفيديو… ' : 'معاينة ') + Math.max(0, t).toFixed(0) + ' / ' + Math.round(pl.T) + ' ث' + (record ? ' — ابقَ في هذه الصفحة' : '');
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  try { src.stop(); } catch (e) {}
  st.clips.forEach(c => c.type === 'video' && c.el.pause());
  if (wake) try { wake.release(); } catch (e) {}
  let blob = null;
  if (rec) {
    await new Promise(r => { rec.onstop = r; try { rec.stop(); } catch (e) { r(); } });
    if (!job.stop && chunks.length) blob = new Blob(chunks, { type: (rec.mimeType || mime || 'video/webm').split(';')[0] });
  }
  st.running = null; $('#stop').hidden = true; $('#play').hidden = false;
  { const eb = $('#export'); eb.classList.remove('busy'); eb.style.setProperty('--p', '0%'); eb.querySelector('.lbl').textContent = 'صنع الفيديو النهائي'; }
  refreshButtons(); drawFirst();
  if (record && blob) { showResult(blob); buzz([20, 40, 20]); }
  else $('#status').textContent = job.stop ? 'أُوقف.' : '';
  if (!record) $('#barFill').style.width = '0';
}
async function restart() {                       // "from the beginning": stop whatever is running, then preview again with the current settings
  if (st.running) { st.running.stop = true; while (st.running) await sleep(30); }
  run(false);
}

let outUrl = null, outFile = null;
function showResult(blob) {
  const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
  outFile = new File([blob], `OSN_video.${ext}`, { type: blob.type });
  if (outUrl) URL.revokeObjectURL(outUrl); outUrl = URL.createObjectURL(blob);
  const v = $('#outVideo'); v.src = outUrl; $('#result').hidden = false; refreshButtons();
  $('#status').textContent = `✓ الفيديو جاهز (${(blob.size / 1048576).toFixed(1)} MB، ${ext})`;
  $('#barFill').style.width = '100%';
  if (ext === 'webm') banner('هذا المتصفح أنتج الفيديو بصيغة WebM. إن لم يقبلها فيسبوك أو تيك توك فافتح التطبيق من Chrome حديث على أندرويد للحصول على MP4.', 'warn');
  $('#result').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* ---------- clips ---------- */
function loadClip(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    if (file.type.startsWith('image/')) {
      const im = new Image(); im.onload = () => resolve({ type: 'image', name: file.name, url, el: im, w: im.naturalWidth, h: im.naturalHeight, dur: 0 }); im.onerror = () => resolve(null); im.src = url;
    } else {
      const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.setAttribute('playsinline', ''); v.crossOrigin = 'anonymous';
      v.onloadeddata = () => resolve({ type: 'video', name: file.name, url, el: v, w: v.videoWidth, h: v.videoHeight, dur: v.duration });
      v.onerror = () => resolve(null); v.src = url;
    }
  });
}
async function addClips(files) {
  $('#status').textContent = 'جاري تحميل الملفات…';
  for (const f of files) { const c = await loadClip(f); if (c) st.clips.push(c); else banner('تعذّر فتح الملف: ' + f.name, 'warn'); }
  $('#status').textContent = ''; renderClips(); drawFirst(); buildThumbs(); drawWave();
}
function renderClips() {
  const s = $('#clipStrip'); s.replaceChildren();
  st.clips.forEach((c, i) => {
    const d = document.createElement('div'); d.className = 'th';
    const m = c.type === 'image' ? Object.assign(new Image(), { src: c.url }) : Object.assign(document.createElement('video'), { src: c.url + '#t=0.1', muted: true, preload: 'metadata' });
    m.style.cssText = 'width:100%;height:100%;object-fit:cover'; if (c.type === 'video') m.setAttribute('playsinline', '');
    const x = document.createElement('button'); x.textContent = '×'; x.onclick = e => { e.stopPropagation(); st.clips.splice(i, 1); renderClips(); drawFirst(); refreshButtons(); buildThumbs(); };
    const b = document.createElement('span'); b.className = 'bg'; b.textContent = c.type === 'video' ? '▶ ' + Math.round(c.dur) + 'ث' : 'صورة';
    d.append(m, x, b); s.append(d);
  });
  $('#clipCount').textContent = st.clips.length + ' ملف'; refreshButtons();
}

/* ---------- filter thumbnails ---------- */
function buildFilters() {
  const box = $('#vfilters'); box.replaceChildren();
  Object.keys(FILTERS).forEach(k => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'pr' + (k === st.filter ? ' on' : ''); b.dataset.k = k;
    b.innerHTML = '<canvas width="64" height="96"></canvas><span>' + FILTERS[k].n + '</span>';
    b.onclick = () => { st.filter = k; document.querySelectorAll('#vfilters .pr').forEach(x => x.classList.toggle('on', x === b)); if (!st.running) drawFirst(); };
    box.append(b);
  });
}
function buildThumbs() {
  const c = st.clips[0]; if (!c) return;
  document.querySelectorAll('#vfilters .pr').forEach(b => {
    const k = b.dataset.k, cc = b.querySelector('canvas'), g = cc.getContext('2d'), spec = FILTERS[k];
    g.fillStyle = '#000'; g.fillRect(0, 0, 64, 96);
    const sc = Math.max(64 / c.w, 96 / c.h);
    if (HAS_CTX_FILTER && spec.css) g.filter = spec.css;
    try { g.drawImage(c.el, (64 - c.w * sc) / 2, (96 - c.h * sc) / 2, c.w * sc, c.h * sc); } catch (e) {}
    g.filter = 'none';
    if (spec.tint) { g.save(); g.globalCompositeOperation = spec.tint[1]; g.globalAlpha = spec.tint[2]; g.fillStyle = spec.tint[0]; g.fillRect(0, 0, 64, 96); g.restore(); }
  });
}

/* ---------- install button ---------- */
let deferred = null;
function initInstall() {
  const btn = $('#installBtn'), hint = $('#installHint');
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (standalone) { btn.hidden = true; return; }
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; });
  window.addEventListener('appinstalled', () => { btn.hidden = true; hint.hidden = true; });
  btn.addEventListener('click', async () => {
    if (deferred) { deferred.prompt(); try { await deferred.userChoice; } catch (e) {} deferred = null; return; }
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
    hint.hidden = false;
    hint.textContent = ios
      ? 'على آيفون: افتح الصفحة من Safari، اضغط زر المشاركة ⬆️ ثم «إضافة إلى الشاشة الرئيسية».'
      : 'من قائمة المتصفح ⋮ اختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية». (افتح الرابط من Chrome إن لم يظهر الخيار).';
  });
}

/* ---------- UI ---------- */
function syncOut() { document.querySelectorAll('.rng').forEach(l => { const i = l.querySelector('input'), o = l.querySelector('output'); if (o) o.textContent = i.id === 'start' ? (+i.value).toFixed(1) + ' ث' : i.id === 'sync' ? (i.value > 0 ? '+' : '') + i.value + ' ms' : i.value + '%'; }); }
function refreshButtons() {
  const ok = !!(st.music && st.clips.length), busy = !!st.running;
  $('#play').disabled = !ok || busy; $('#export').disabled = !ok || busy; $('#replay').disabled = !ok || (busy && !!(st.running && st.running.stop));
  const d = { music: !!st.music, clips: st.clips.length > 0, make: !!outUrl };
  document.querySelectorAll('#steps li').forEach(li => li.classList.toggle('done', d[li.dataset.s]));
  $('#musicTag').textContent = st.music ? `${Math.round(st.music.bpm)} BPM` : ''; $('#musicTag').classList.toggle('ok', !!st.music);
  $('#clipTag').textContent = st.clips.length ? st.clips.length + ' ملف' : ''; $('#clipTag').classList.toggle('ok', st.clips.length > 0);
  $('#vsheet').classList.toggle('live', st.clips.length > 0);
  $('#musicDrop').classList.toggle('has', !!st.music); $('#clipDrop').classList.toggle('has', st.clips.length > 0);
  if (!st.running) $('#status').textContent = !st.music && !st.clips.length ? 'اختر الأغنية والمقاطع للبدء' : !st.music ? 'اختر الأغنية' : !st.clips.length ? 'أضف فيديوهات أو صورًا' : (outUrl ? $('#status').textContent : 'جاهز: عاين ثم اصنع الفيديو');
}
const buzz = p => { try { navigator.vibrate && navigator.vibrate(p); } catch (e) {} };

/* segmented controls: every <select data-seg> becomes a row of buttons (the select stays as the value holder) */
function buildSegs() {
  document.querySelectorAll('select[data-seg]').forEach(sel => {
    const seg = document.createElement('div'); seg.className = 'seg'; sel.hidden = true; sel.after(seg);
    const paint = () => [...seg.children].forEach(b => b.classList.toggle('on', b.dataset.v === sel.value));
    [...sel.options].forEach(o => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = o.textContent; b.dataset.v = o.value;
      b.onclick = () => { sel.value = o.value; paint(); buzz(8); sel.dispatchEvent(new Event('input', { bubbles: true })); sel.dispatchEvent(new Event('change', { bubbles: true })); };
      seg.append(b);
    });
    paint();
  });
}

/* waveform of the song with the used window and the cut points */
function drawWave() {
  const m = st.music, c = $('#wave'); if (!m) return;
  const g = c.getContext('2d'), W = c.width, H = c.height;
  if (!m.bars) { const n = 220, bars = new Float32Array(n), env = m.env, per = env.length / n; let mx = 0; for (let i = 0; i < n; i++) { let s = 0, a = Math.floor(i * per), b = Math.max(a + 1, Math.floor((i + 1) * per)); for (let j = a; j < b; j++) s = Math.max(s, env[j]); bars[i] = s; mx = Math.max(mx, s); } for (let i = 0; i < n; i++) bars[i] /= mx || 1; m.bars = bars; }
  g.clearRect(0, 0, W, H);
  const dur = m.duration, S = +$('#start').value, len = Math.min(+$('#len').value, dur - S), n = m.bars.length, bw = W / n;
  g.fillStyle = '#ffe1002e'; g.fillRect(S / dur * W, 0, len / dur * W, H);
  for (let i = 0; i < n; i++) { const h = Math.max(3, m.bars[i] * (H - 14)), x = i * bw, inWin = (i + .5) / n * dur >= S && (i + .5) / n * dur <= S + len; g.fillStyle = inWin ? '#ffe100' : '#4b586b'; g.fillRect(x + 1, (H - h) / 2, Math.max(1, bw - 2), h); }
  try { const pl = plan(); g.fillStyle = '#ffffffcc'; pl.segs.forEach((sg, i) => { if (i) g.fillRect((pl.S + sg.a) / dur * W - 1, 0, 2, H); }); } catch (e) {}
}
function init() {
  buildFilters(); buildSegs(); setRes(); syncOut(); drawFirst(); initInstall(); refreshButtons();
  $('#fxNote').textContent = HAS_CTX_FILTER ? '' : 'هذا المتصفح (غالبًا Safari) لا يدعم فلاتر الفيديو الكاملة، ستظهر ألوان الفلتر فقط. للحصول على أفضل نتيجة استعمل Chrome على أندرويد.';
  if (!(window.MediaRecorder && HTMLCanvasElement.prototype.captureStream)) banner('هذا المتصفح لا يدعم تسجيل الفيديو. افتح التطبيق من Chrome على أندرويد أو الحاسوب.', 'warn');
  $('#music').addEventListener('change', e => { if (e.target.files[0]) loadMusic(e.target.files[0]); e.target.value = ''; });
  $('#clips').addEventListener('change', e => { addClips([...e.target.files]); e.target.value = ''; });
  $('#clipClear').addEventListener('click', () => { st.clips = []; renderClips(); drawFirst(); });
  document.querySelectorAll('input[type=range]').forEach(i => i.addEventListener('input', () => { syncOut(); if (!st.running) drawFirst(); }));
  ['start', 'len', 'every', 'tempo', 'mode', 'trans', 'shuffle'].forEach(id => $('#' + id).addEventListener('input', () => { if (st.music && st.clips.length) drawWave(); }));
  { const w = $('#wave'), pick = e => { const r = w.getBoundingClientRect(), x = (e.clientX - r.left) / r.width; const s = $('#start'); s.value = Math.max(0, Math.min(+s.max, Math.round(x * st.music.duration * 2) / 2)); s.dispatchEvent(new Event('input', { bubbles: true })); };
    let down = false; w.addEventListener('pointerdown', e => { down = true; w.setPointerCapture(e.pointerId); pick(e); }); w.addEventListener('pointermove', e => { if (down) pick(e); }); w.addEventListener('pointerup', () => { down = false; }); }
  $('#installBtn').addEventListener('click', () => buzz(8));
  ['pulse', 'logo', 'endcard', 'title'].forEach(id => $('#' + id).addEventListener('input', () => { if (!st.running) drawFirst(); }));
  $('#res').addEventListener('change', () => { setRes(); drawFirst(); });
  $('#play').addEventListener('click', () => run(false));
  $('#replay').addEventListener('click', restart);
  $('#export').addEventListener('click', () => run(true));
  $('#stop').addEventListener('click', () => { if (st.running) st.running.stop = true; });
  $('#saveVid').addEventListener('click', () => { if (!outUrl) return; const a = document.createElement('a'); a.href = outUrl; a.download = outFile.name; document.body.append(a); a.click(); a.remove(); });
  $('#shareVid').addEventListener('click', async () => {
    if (!outFile) return;
    try { await navigator.share({ files: [outFile] }); } catch (e) { if (e.name !== 'AbortError') banner(`تعذّرت المشاركة [${e.name}] ${e.message}. استعمل «حفظ في الهاتف» ثم انشره من التطبيق.`, 'warn'); }
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();
