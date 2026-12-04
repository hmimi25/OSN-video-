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

const st = { clips: [], music: null, filter: 'osn', running: null, actx: null, style: null, adj: { css: '', warm: 0, vig: 0, grain: 0, shake: true, ramp: true } };
const cv = $('#stage'), ctx = cv.getContext('2d');
const logoImg = new Image(); logoImg.src = 'crest.png';

/* ---------- frame bank: frames of a video range kept as JPEGs, so they can be played BACKWARDS (reverse / rewind / outro) ---------- */
const seekTo = (el, t) => new Promise(res => { if (Math.abs(el.currentTime - t) < 0.01 && el.readyState >= 2) return res(); let d = false; const f = () => { if (!d) { d = true; res(); } }; el.addEventListener('seeked', f, { once: true }); try { el.currentTime = t; } catch (e) { f(); } setTimeout(f, 2500); });
async function captureFrames(el, t0, t1, maxW = 960) {
  const sw = Math.min(el.videoWidth || 640, maxW), sh = Math.round(sw * (el.videoHeight || 360) / (el.videoWidth || 640));
  const c = document.createElement('canvas'); c.width = sw; c.height = sh; const g = c.getContext('2d'), frames = [], jobs = [];
  const take = mt => { g.drawImage(el, 0, 0, sw, sh); jobs.push(new Promise(r => c.toBlob(b => { if (b) frames.push({ t: mt, blob: b }); r(); }, 'image/jpeg', .9))); };
  el.muted = true;
  if (el.requestVideoFrameCallback) {
    await seekTo(el, t0); el.playbackRate = 1;
    await new Promise(res => {
      let done = false; const fin = () => { if (!done) { done = true; try { el.pause(); } catch (e) {} res(); } };
      const cb = (now, meta) => { if (done) return; const mt = meta.mediaTime; if (mt >= t0 - 0.02 && mt <= t1 + 0.03) take(mt); if (mt >= t1 - 0.01 || el.ended) fin(); else el.requestVideoFrameCallback(cb); };
      el.requestVideoFrameCallback(cb); el.addEventListener('ended', fin, { once: true }); el.play().catch(fin); setTimeout(fin, (t1 - t0) * 1500 + 6000);
    });
  } else { for (let t = t0; t <= t1; t += 1 / 24) { await seekTo(el, t); take(t); } }
  await Promise.all(jobs); frames.sort((a, b) => a.t - b.t); return frames;
}
class FrameBank {
  constructor(frames) { this.f = frames; this.bm = new Map(); this.busy = new Set(); this.w = 0; this.h = 0; }
  idxAt(t) { const f = this.f; let lo = 0, hi = f.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (f[m].t < t) lo = m + 1; else hi = m; } return lo > 0 && Math.abs(f[lo - 1].t - t) < Math.abs(f[lo].t - t) ? lo - 1 : lo; }
  async decode(i) { if (i < 0 || i >= this.f.length || this.bm.has(i) || this.busy.has(i)) return; this.busy.add(i); try { this.bm.set(i, await createImageBitmap(this.f[i].blob)); } catch (e) { /* ignore */ } this.busy.delete(i); }
  warm(i, dir) { for (let k = 0; k < 14; k++) this.decode(i + dir * k); for (const [j, b] of this.bm) if (Math.abs(j - i) > 26) { try { b.close(); } catch (e) {} this.bm.delete(j); } }
  async preload(t, dir) { const i = this.idxAt(t), p = []; for (let k = 0; k < 10; k++) p.push(this.decode(i + dir * k)); await Promise.all(p); }
  frame(t, dir) {
    const i = this.idxAt(t); this.warm(i, dir);
    if (this.bm.has(i)) return this.bm.get(i);
    for (let d = 1; d < 8; d++) { if (this.bm.has(i - d)) return this.bm.get(i - d); if (this.bm.has(i + d)) return this.bm.get(i + d); }
    return null;
  }
}
const revBuf = b => { if (!b) return null; const n = b.length, o = st.actx.createBuffer(b.numberOfChannels, n, b.sampleRate); for (let c = 0; c < b.numberOfChannels; c++) { const a = b.getChannelData(c), d = o.getChannelData(c); for (let i = 0; i < n; i++) d[i] = a[n - 1 - i]; } return o; };

/* ---------- intro / outro: the same club logo clip, played forward at the start and REVERSED at the end ---------- */
const getCtx = () => (st.actx = st.actx || new (window.AudioContext || window.webkitAudioContext)());
async function fetchPlate(src) {
  const blob = typeof src === 'string' ? await (await fetch(src)).blob() : src, url = URL.createObjectURL(blob);
  const el = document.createElement('video'); el.muted = true; el.playsInline = true; el.preload = 'auto'; el.setAttribute('playsinline', ''); el.src = url;
  await new Promise((res, rej) => { el.onloadeddata = res; el.onerror = () => rej(new Error('تعذّر فتح فيديو الإنترو')); });
  let buf = null; try { buf = await getCtx().decodeAudioData(await blob.arrayBuffer()); } catch (e) { /* no audio track */ }
  return { el, dur: el.duration, w: el.videoWidth, h: el.videoHeight, buf };
}
function ioText(t) { const e = $('#ioInfo'); if (e) e.textContent = t; }
async function loadDefaultIO() {
  if (st.ioLoading) return st.ioLoading;
  st.ioLoading = (async () => {
    try {
      if (!st.intro) st.intro = await fetchPlate('intro.mp4');
      if (!st.outro) { const o = await fetchPlate('outro.mp4'); st.outro = o; if (!o.buf && st.intro.buf) o.buf = revBuf(st.intro.buf); }
      ioText('✓ إنترو OSN (الشعار) + أوترو هو نفس الإنترو معكوسًا بالصورة والصوت.');
    } catch (e) { ioText('تعذّر تحميل الإنترو الافتراضي (intro.mp4 / outro.mp4 غير مرفوعين في GitHub).'); }
    st.ioLoading = null;
  })();
  return st.ioLoading;
}
async function setCustomIntro(file) {
  ioText('جاري تحميل الإنترو…');
  try {
    const p = await fetchPlate(file); st.intro = p; st.introCustom = true;
    if (!st.outroCustom) {
      ioText('جاري عكس الإنترو لصنع الأوترو…');
      const fr = await captureFrames(p.el, 0, Math.max(0.1, p.dur - 0.03)); if (fr.length < 4) throw new Error('تعذّر عكس الفيديو');
      const bank = new FrameBank(fr); st.outro = { bank, dur: p.dur, w: p.w, h: p.h, buf: revBuf(p.buf), custom: true };
    }
    ioText('✓ إنترو مخصص (' + p.dur.toFixed(1) + ' ث) والأوترو = نفسه معكوسًا.');
  } catch (e) { banner('تعذّر الإنترو: ' + (e.message || e), 'warn'); ioText('تعذّر الإنترو المخصص.'); }
}
async function setCustomOutro(file) {
  try { st.outro = await fetchPlate(file); st.outroCustom = true; ioText('✓ أوترو مخصص (' + st.outro.dur.toFixed(1) + ' ث).'); } catch (e) { banner('تعذّر الأوترو: ' + (e.message || e), 'warn'); }
}
async function resetIO() { st.intro = st.outro = null; st.introCustom = st.outroCustom = false; await loadDefaultIO(); }
function drawPlate(m, u) {
  const W = cv.width, H = cv.height; ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none'; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  let media = null, mw = m.w, mh = m.h;
  if (m.bank) { const fr = m.bank.frame(m.dur - u, -1); if (fr) { media = fr; mw = fr.width; mh = fr.height; } }
  else if (m.el.readyState >= 2) media = m.el;
  if (media) try { drawMedia(media, mw, mh, W, H, 1, null); } catch (e) { /* not ready */ }
}
function keepPlaying(m, u) {
  if (!m.el) return;
  if (m.el.paused) { try { m.el.currentTime = u; } catch (e) {} m.el.play().catch(() => {}); }
  else if (Math.abs(m.el.currentTime - u) > 0.25) { try { m.el.currentTime = u; } catch (e) {} }
}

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

const MIX = ['punch', 'slide', 'flash', 'twist', 'punch', 'glitch', 'whip', 'push', 'dip', 'slide'];
function plan() {
  const m = st.music, mult = +$('#tempo').value || 1, all = beatList(m, mult);
  let S = +$('#start').value, bi = 0;
  if (all.length) { for (let i = 0; i < all.length; i++) if (Math.abs(all[i].t - S) < Math.abs(all[bi].t - S)) bi = i; S = all[bi].t; } // start exactly on a beat
  const len = Math.max(3, Math.min(+$('#len').value, m.duration - S)), end = S + len, every = $('#every').value;
  const win = all.filter(b => b.t >= S - 1e-6 && b.t < end - 0.3);
  const useRef = !!(st.style && $('#useRef').checked && all.length > bi + 2);
  let cuts = [], beats = [], refTr = null, refShots = null;
  if (useRef) {
    // follow the reference edit: same shot lengths (counted in beats) and the same transitions, on the beats of the new song
    const timeAt = pos => { const k = Math.floor(pos), f = pos - k, a = all[bi + k], b = all[bi + k + 1]; if (!a) return Infinity; return b ? a.t + (b.t - a.t) * f : a.t + m.period * f; };
    const durs = st.style.durs, shots = st.style.shots || []; let pos = 0, k = 0; cuts = [0]; refTr = []; refShots = [shots[0] || null];
    if ($('#refTime').value === 'exact' && st.style.cutTimes && st.style.cutTimes.length) {
      // same timing as the reference, in seconds (snapped to a beat when one is within 70 ms); the pattern repeats if the song part is longer
      const nearest = tm => { let b = null; win.forEach(x => { if (!b || Math.abs(x.t - S - tm) < Math.abs(b.t - S - tm)) b = x; }); return b; };
      for (let rep = 0; rep < 30 && cuts[cuts.length - 1] < len - 0.25; rep++) {
        const base = rep * st.style.secs;
        if (rep && base >= len - 0.25) break;
        if (rep) { cuts.push(base); refTr.push('none'); refShots.push(shots[0] || null); }
        st.style.cutTimes.forEach((ct, j) => {
          let tm = base + ct; if (!(tm < len - 0.25) || tm - cuts[cuts.length - 1] < 0.18) return;
          const nb = nearest(tm); if (nb && Math.abs(nb.t - S - tm) < 0.07) tm = nb.t - S;
          cuts.push(tm); refTr.push(st.style.trans[j] || 'none'); refShots.push(shots[j + 1] || null);
        });
      }
    } else
    for (let guard = 0; guard < 400; guard++) {
      pos += durs[k % durs.length]; const tm = timeAt(pos) - S;
      if (!(tm < len - 0.25)) break;
      if (tm - cuts[cuts.length - 1] >= 0.18) { cuts.push(tm); refTr.push(st.style.trans[k % st.style.trans.length]); refShots.push(shots.length ? shots[(k + 1) % shots.length] : null); }
      k++;
    }
    win.forEach(b => beats.push({ t: b.t - S, e: b.e, cut: cuts.some(c => Math.abs(c - (b.t - S)) < 0.09) }));
  } else {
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
  }
  if (!cuts.length) cuts.push(0);
  cuts.push(len);
  const order = st.clips.map((_, i) => i);
  if ($('#shuffle').checked) for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  const used = st.clips.map(() => 0), segs = [], T = $('#trans').value;
  for (let i = 0; i < cuts.length - 1; i++) {
    const ci = order[i % order.length], c = st.clips[ci], d = cuts[i + 1] - cuts[i];
    let src = 0;
    if (c.type === 'video' && c.dur > d + 0.2) { src = used[ci]; if (src + d > c.dur - 0.1) src = 0; used[ci] = src + d; }
    const tr = useRef ? (i ? refTr[i - 1] : 'none') : (T === 'mix' ? MIX[i % MIX.length] : T);
    const sg = { a: cuts[i], b: cuts[i + 1], clip: c, src, prepped: false, tr, dir: i % 2 ? -1 : 1 };
    const sh = useRef && refShots && refShots[i];
    if (sh && c.type === 'video') { if (sh.spd && $('#refSpeed').checked) sg.spd = sh.spd.slice(); if (sh.rev && $('#refRev').checked) sg.rev = { p: sh.rev.p }; }
    segs.push(sg);
  }
  const director = !!$('#director').checked;
  if (director) applyDirector(segs, beats, $('#slow').value);
  if ($('#rewind').checked) {                     // manual rewind (play forward then back) on some strong beats
    const beatE = t => { let e = 0.6; for (const b of beats) { if (b.t <= t + 0.05) e = b.e; else break; } return e; };
    let last = -9; segs.forEach((sg, i) => { if (i > 0 && !sg.rev && sg.clip.type === 'video' && sg.b - sg.a >= 0.8 && i - last >= 4 && beatE(sg.a) >= 0.9) { sg.rev = { p: 0.6 }; last = i; } });
  }
  segs.forEach(sg => {
    const d = sg.b - sg.a, c = sg.clip;
    if (sg.rev) {
      if (c.type !== 'video' || d < 0.5 || c.dur < d * 0.4 + 0.3) delete sg.rev;
      else { sg.rev.p = Math.max(0.25, Math.min(0.8, sg.rev.p)); sg.src = Math.max(0, Math.min(sg.src || 0, c.dur - d * sg.rev.p - 0.08)); delete sg.spd; delete sg.prof; }
    }
    if (sg.spd) { if (c.type !== 'video' || d < 0.3) delete sg.spd; else { sg.prof = sg.prof || {}; sg.src = Math.max(0, Math.min(sg.src || 0, c.dur - consumed(sg, d, 1) - 0.05)); } }
    sg.prepped = false;
  });
  return { S, T: len, segs, beats, director };
}

const bankCache = new Map();
async function prepRev(pl, job) {                // capture the source frames of every reversed shot BEFORE playing, so they can be shown backwards
  const rs = pl.segs.filter(sg => sg.rev); if (!rs.length) return;
  for (let k = 0; k < rs.length; k++) {
    if (job.stop) return;
    const sg = rs[k], d = sg.b - sg.a, tf = d * sg.rev.p, key = sg.clip.name + '|' + sg.src.toFixed(2) + '|' + tf.toFixed(2);
    $('#status').textContent = `جاري تجهيز الريفارس ${k + 1}/${rs.length}…`;
    let bank = bankCache.get(key);
    if (!bank) {
      const fr = await captureFrames(sg.clip.el, sg.src, sg.src + tf + 0.06, 720);
      if (fr.length < 3) { delete sg.rev; continue; }
      bank = new FrameBank(fr); bankCache.set(key, bank); if (bankCache.size > 12) bankCache.delete(bankCache.keys().next().value);
    }
    sg.bank = bank; sg.pseudo = { type: 'image', el: null, w: 0, h: 0, autoB: sg.clip.autoB };
    await bank.preload(sg.src, 1);
  }
}
const revTime = (sg, dt) => { const L = sg.b - sg.a, tf = sg.rev.p * L; return dt < tf ? sg.src + dt : Math.max(sg.src, sg.src + tf - (dt - tf) * 1.15); };

/* ---------- speed ramps / slow motion ---------- */
const ease = x => x * x * (3 - 2 * x);
function rateAt(seg, u) {                         // fast → slow-motion hold on the beat → fast again
  if (seg.spd) { const q = seg.spd; return u < .5 ? q[0] + (q[1] - q[0]) * ease(u / .5) : q[1] + (q[2] - q[1]) * ease((u - .5) / .5); }   // speed profile copied from the reference
  const f = seg.prof.floor;
  if (u < 0.3) return 1.25 + (f - 1.25) * ease(u / 0.3);
  if (u < 0.62) return f;
  return f + (1.7 - f) * ease((u - 0.62) / 0.38);
}
function consumed(seg, d, u1) { let s = 0; const n = 60; for (let i = 0; i < n; i++) { const u = (i + .5) / n * u1; s += rateAt(seg, u) * (u1 / n) * d; } return s; }   // seconds of source used

/* ---------- drawing ---------- */
function drawMedia(media, mw, mh, W, H, zoom, fx) {
  const sc = Math.max(W / mw, H / mh) * zoom, dw = mw * sc, dh = mh * sc;
  let x0 = (W - dw) / 2;
  if (fx != null && dw > W + 1) x0 = Math.min(0, Math.max(W - dw, W / 2 - fx * dw));      // reframe: keep the action in the 9:16 window
  ctx.drawImage(media, x0, (H - dh) / 2, dw, dh);
}
const rnd = x => { const q = Math.sin(x * 12.9898) * 43758.5453; return q - Math.floor(q); };   // deterministic noise: preview == export
function paint(c, W, H, o) {
  if (c.type === 'video' && c.el.readyState < 2) return;
  const spec = FILTERS[st.filter] || FILTERS.none, k = o.k, ab = c.autoB && Math.abs(c.autoB - 1) > 0.02 ? `brightness(${c.autoB.toFixed(3)}) ` : '';
  const base = HAS_CTX_FILTER ? (ab + st.adj.css).trim() : '', preset = HAS_CTX_FILTER ? spec.css : '';
  const usePreset = !!preset && k > 0, al = o.alpha == null ? 1 : o.alpha;
  const blend = c.type === 'video' && c.blend && c.have >= 2 && c.el.playbackRate < 0.85;
  const draw = () => {
    if (!blend) { drawMedia(c.el, c.w, c.h, W, H, o.kb, o.fx); return; }
    const a0 = ctx.globalAlpha, a = Math.max(0, Math.min(1, (performance.now() - c.fAt) / 1000 / (c.fdt / Math.max(.2, c.el.playbackRate))));
    drawMedia(c.snap[c.si ^ 1], c.snapW, c.snapH, W, H, o.kb, o.fx); ctx.globalAlpha = a0 * a; drawMedia(c.snap[c.si], c.snapW, c.snapH, W, H, o.kb, o.fx); ctx.globalAlpha = a0;   // frame blending = smooth slow-motion
  };
  ctx.save(); ctx.translate(W / 2 + (o.dx || 0), H / 2 + (o.dy || 0)); if (o.rot) ctx.rotate(o.rot); ctx.scale(o.zoom, o.zoom); ctx.translate(-W / 2, -H / 2);
  try {
    if (!usePreset || k < 1) { ctx.globalAlpha = al; ctx.filter = base || 'none'; draw(); }
    if (usePreset) { ctx.globalAlpha = al * k; ctx.filter = (base + ' ' + preset).trim(); draw(); }
  } catch (e) { /* not ready yet */ }
  ctx.filter = 'none'; ctx.restore(); ctx.globalAlpha = 1;
}
function startBlend(c) {
  if (c.type !== 'video' || c.blend || !c.el.requestVideoFrameCallback) return;
  const sw = Math.min(c.w, 720), sh = Math.round(sw * c.h / c.w), mk = () => { const k = document.createElement('canvas'); k.width = sw; k.height = sh; return k; };
  Object.assign(c, { blend: true, snap: [mk(), mk()], si: 0, lastMT: -1, fdt: 1 / 30, fAt: performance.now() - 1e3, snapW: sw, snapH: sh, have: 0 });
  const cb = (now, meta) => {
    if (!c.blend) return;
    c.si ^= 1; try { c.snap[c.si].getContext('2d').drawImage(c.el, 0, 0, sw, sh); } catch (e) {}
    if (c.lastMT >= 0 && meta.mediaTime > c.lastMT) c.fdt = Math.min(0.12, meta.mediaTime - c.lastMT);
    c.lastMT = meta.mediaTime; c.fAt = now; c.have = Math.min(2, c.have + 1); c.el.requestVideoFrameCallback(cb);
  };
  c.el.requestVideoFrameCallback(cb);
}
let grainPat = null;
function drawFx(W, H, k, t) {
  const spec = FILTERS[st.filter] || FILTERS.none, A = st.adj;
  if (spec.tint) { ctx.save(); ctx.globalCompositeOperation = spec.tint[1]; ctx.globalAlpha = spec.tint[2] * k; ctx.fillStyle = spec.tint[0]; ctx.fillRect(0, 0, W, H); ctx.restore(); }
  if (A.warm) { ctx.save(); ctx.globalCompositeOperation = 'soft-light'; ctx.globalAlpha = Math.min(1, Math.abs(A.warm) * 0.5); ctx.fillStyle = A.warm > 0 ? '#ff9a3c' : '#3c8cff'; ctx.fillRect(0, 0, W, H); ctx.restore(); }
  const vig = (spec.vig || 0) * k + A.vig * 0.7;
  if (vig > 0.01) {
    const gr = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * .35, W / 2, H / 2, Math.max(W, H) * .75);
    gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, `rgba(0,0,0,${Math.min(.85, vig)})`);
    ctx.fillStyle = gr; ctx.fillRect(0, 0, W, H);
  }
  if (A.grain > 0.01) {
    if (!grainPat) { const g = document.createElement('canvas'); g.width = g.height = 160; const x = g.getContext('2d'), im = x.createImageData(160, 160); for (let i = 0; i < im.data.length; i += 4) { const v = 90 + Math.random() * 120; im.data[i] = im.data[i + 1] = im.data[i + 2] = v; im.data[i + 3] = 255; } x.putImageData(im, 0, 0); grainPat = ctx.createPattern(g, 'repeat'); }
    ctx.save(); ctx.globalCompositeOperation = 'overlay'; ctx.globalAlpha = A.grain * 0.45; ctx.translate(rnd(t * 31) * 160, rnd(t * 17 + 3) * 160); ctx.fillStyle = grainPat; ctx.fillRect(-160, -160, W + 320, H + 320); ctx.restore();
  }
}
const TR = 0.2;
function drawFrame(pl, t) {                      // t = time inside the video (already shifted by the sync offset)
  const W = cv.width, H = cv.height, k = +$('#vint').value / 100, A = st.adj;
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none'; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  let si = pl.segs.findIndex(s => t >= s.a && t < s.b); if (si < 0) si = t < 0 ? 0 : pl.segs.length - 1;
  const seg = pl.segs[si], dt = Math.max(0, t - seg.a), segLen = seg.b - seg.a, c0 = seg.clip, pulseOn = $('#pulse').checked;
  let c = c0;
  if (seg.rev && seg.bank) { const fr = seg.bank.frame(revTime(seg, dt), dt < seg.rev.p * segLen ? 1 : -1); if (fr) { seg.pseudo.el = fr; seg.pseudo.w = fr.width; seg.pseudo.h = fr.height; seg.pseudo.autoB = c0.autoB; } if (seg.pseudo.el) c = seg.pseudo; }
  let zoom = 1, dx = 0, dy = 0, rot = 0, flash = 0, flashC = '#fff', under = null, glitch = 0, o2 = null;
  // beat pulse (every beat = small zoom punch, cut = bigger) and camera shake on the strong beats
  if (pl.beats.length) {
    let b = null; for (let i = pl.beats.length - 1; i >= 0; i--) if (pl.beats[i].t <= t) { b = pl.beats[i]; break; }
    if (b) {
      if (pulseOn) { const d = Math.max(0, 1 - (t - b.t) / 0.22); zoom += (b.cut ? 0.05 : 0.022) * (0.55 + 0.45 * Math.min(1, b.e)) * d * d; }
      if (A.shake && b.e >= 0.8) { const d = Math.max(0, 1 - (t - b.t) / 0.2), amp = W * 0.016 * d * (b.cut ? 1 : 0.6), q = Math.floor(t * 40); dx += (rnd(q + b.t * 7) - .5) * 2 * amp; dy += (rnd(q * 1.7 + b.t * 3) - .5) * 2 * amp; zoom *= 1 + 0.03 * d; }
    }
  }
  const kb = c0.type === 'image' ? 1 + 0.1 * Math.min(1, dt / Math.max(segLen, .5)) : 1.0;
  if (si > 0 && dt < TR && seg.tr !== 'none') {
    const p = dt / TR, e = 1 - Math.pow(1 - p, 3), ps = pl.segs[si - 1], prev = ps.rev && ps.pseudo && ps.pseudo.el ? ps.pseudo : ps.clip;
    switch (seg.tr) {
      case 'punch': zoom *= 1 + 0.18 * (1 - e); flash = 0.3 * (1 - p); break;
      case 'push': zoom *= 1 + 0.16 * Math.min(1, dt / 0.3); flash = 0.2 * (1 - p); break;
      case 'slide': dx += seg.dir * W * 0.55 * (1 - e); under = prev; zoom *= 1.03; o2 = { dx: seg.dir * W * 0.55 * (1 - e) * 1.25 }; break;
      case 'whip': dy += seg.dir * H * 0.5 * (1 - e); under = prev; zoom *= 1.03; o2 = { dy: seg.dir * H * 0.5 * (1 - e) * 1.25 }; break;
      case 'dip': flash = 0.75 * (1 - p); zoom *= 1 + 0.06 * (1 - e); break;
      case 'flash': flash = 0.95 * Math.pow(1 - p, 1.5); zoom *= 1 + 0.05 * (1 - e); break;
      case 'dark': flash = 0.85 * (1 - p); flashC = '#000'; break;
      case 'twist': rot += seg.dir * 0.16 * (1 - e); zoom *= 1 + 0.25 * (1 - e); flash = 0.15 * (1 - p); break;
      case 'glitch': glitch = 1 - p; zoom *= 1 + 0.04 * (1 - p); break;
    }
  }
  if (under) paint(under, W, H, { zoom: 1, kb: 1, k });
  if (o2) paint(c, W, H, { zoom, kb, k, dx: o2.dx || 0, dy: o2.dy || 0, alpha: 0.35, fx: seg.fx });   // motion ghost
  paint(c, W, H, { zoom, kb, k, dx, dy, rot, fx: seg.fx });
  drawFx(W, H, k, t);
  if (glitch > 0) {                              // horizontal slice displacement + colour fringes
    const n = 9, q = Math.floor(t * 50);
    for (let i = 0; i < n; i++) { const y = Math.floor(rnd(q + i * 3.1) * H), hh = Math.floor(H * (0.02 + rnd(q + i * 5.7) * 0.07)), sh = (rnd(q + i * 9.3) - .5) * W * 0.18 * glitch; ctx.drawImage(cv, 0, y, W, hh, sh, y, W, hh); }
    ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.globalAlpha = 0.22 * glitch; ctx.fillStyle = rnd(q) > .5 ? '#00e5ff' : '#ff2bd6'; ctx.fillRect(0, 0, W, H); ctx.restore();
  }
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
  if (pl.intro) { if (t < 0.22) { ctx.globalAlpha = 0.85 * (1 - Math.max(0, t) / 0.22); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H); ctx.globalAlpha = 1; } }   // flash straight out of the intro
  else if (t < 0.3) { ctx.globalAlpha = 1 - Math.max(0, t) / 0.3; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); ctx.globalAlpha = 1; }   // fade in
  const endLen = 1.6;
  if ($('#endcard').checked && !pl.hasOutro && t > pl.T - endLen) {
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
  const finishEarly = () => { st.running = null; $('#stop').hidden = true; $('#play').hidden = false; refreshButtons(); drawFirst(); $('#status').textContent = 'أُوقف.'; };
  try { await prepRev(pl, job); } catch (e) { console.error(e); pl.segs.forEach(sg => { if (sg.rev && !sg.bank) delete sg.rev; }); }
  if (job.stop) return finishEarly();
  let io = {};
  if ($('#introOn').checked) { $('#status').textContent = 'جاري تجهيز الإنترو…'; await loadDefaultIO(); io = { intro: st.intro, outro: st.outro }; }
  const I = io.intro ? io.intro.dur : 0, O = io.outro ? io.outro.dur : 0, TOT = I + pl.T + O;
  pl.intro = !!io.intro; pl.hasOutro = !!io.outro;
  if (io.intro) await seekTo(io.intro.el, 0);
  if (io.outro) { if (io.outro.bank) await io.outro.bank.preload(io.outro.dur, -1); else await seekTo(io.outro.el, 0); }
  { const s0 = pl.segs[0]; if (s0.clip.type === 'video' && !s0.rev) { await seekTo(s0.clip.el, s0.src); s0.prepped = true; } }
  if (job.stop) return finishEarly();
  const src = actx.createBufferSource(); src.buffer = st.music.buf;
  const gain = actx.createGain(), gi = actx.createGain(); src.connect(gain);
  let rec = null, chunks = [], mime = '';
  if (record) {
    const dest = actx.createMediaStreamDestination(); gain.connect(dest); gi.connect(dest);
    const stream = cv.captureStream(30); dest.stream.getAudioTracks().forEach(tr => stream.addTrack(tr));
    mime = pickMime();
    rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 7e6, audioBitsPerSecond: 192e3 } : undefined);
    rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.start(500);
  } else { gain.connect(actx.destination); gi.connect(actx.destination); }
  let wake = null; try { wake = await navigator.wakeLock.request('screen'); } catch (e) {}
  const outLat = record ? 0 : (actx.outputLatency || actx.baseLatency || 0);   // speakers play the sound a bit late: delay the picture to match
  const lat = (record ? REC_LAT : VIEW_LAT - outLat) + (+$('#sync').value) / 1000;
  const t0 = actx.currentTime + 0.3, extra = [];
  const play = (buf, at) => { if (!buf) return; const sn = actx.createBufferSource(); sn.buffer = buf; sn.connect(gi); sn.start(at); extra.push(sn); };
  if (io.intro) play(io.intro.buf, t0);
  if (io.outro) play(io.outro.buf, t0 + I + pl.T);
  gain.gain.setValueAtTime(0, t0 + I); gain.gain.linearRampToValueAtTime(1, t0 + I + 0.04);
  gain.gain.setValueAtTime(1, t0 + I + pl.T - 1.2); gain.gain.linearRampToValueAtTime(0, t0 + I + pl.T);
  src.start(t0 + I, pl.S, pl.T + 0.1);
  let cur = -1, pendingPause = null, outroStarted = false;
  $('#stop').hidden = false; $('#play').hidden = true; if (record) $('#export').classList.add('busy'); buzz(15);
  if (record) $('#result').hidden = true;
  $('#barFill').style.width = '0';
  await new Promise(resolve => {
    const tick = () => {
      if (job.stop) return resolve();
      const t = actx.currentTime - t0;
      if (t >= TOT) return resolve();
      const ta = Math.max(0, t + lat);
      if (io.intro && ta < I) { drawPlate(io.intro, ta); keepPlaying(io.intro, ta); }
      else if (io.outro && ta >= I + pl.T) {
        if (!outroStarted) { outroStarted = true; st.clips.forEach(c => c.type === 'video' && c.el.pause()); try { io.intro && io.intro.el.pause(); } catch (e) {} }
        const u = Math.min(O, ta - I - pl.T); drawPlate(io.outro, u); if (!io.outro.bank) keepPlaying(io.outro, u);
      } else {
        const tv = ta - I, si = drawFrame(pl, tv), seg = pl.segs[si];
        if (si !== cur) {
          if (pendingPause) { pendingPause.clip.el.pause(); pendingPause = null; }
          if (cur >= 0 && pl.segs[cur].clip.type === 'video' && pl.segs[cur].clip !== seg.clip) pendingPause = { clip: pl.segs[cur].clip, at: tv + 0.25 };
          if (cur >= 0) pl.segs[cur].clip.blend = false;
          cur = si; if (seg.prof) startBlend(seg.clip);
          if (seg.clip.type === 'video') { const v = seg.clip.el; if (seg.rev) v.pause(); else { if (!seg.prepped) { try { v.currentTime = seg.src; } catch (e) {} } v.play().catch(() => {}); } }
        }
        if (pendingPause && tv > pendingPause.at) { pendingPause.clip.el.pause(); pendingPause = null; }
        if (seg.clip.type === 'video' && !seg.rev) {
          const sl = seg.b - seg.a, u = Math.max(0, Math.min(1, (tv - seg.a) / sl)); let r = 1;
          if (seg.prof) r = rateAt(seg, u); else if (!pl.director && st.adj.ramp && sl > 0.45) r = Math.max(0.5, Math.min(2, 0.55 + 1.25 * Math.pow(u, 1.4)));
          try { seg.clip.el.playbackRate = Math.max(0.15, Math.min(2.5, r)); } catch (e) {}
        }
        const nx = pl.segs[si + 1];
        if (nx && !nx.prepped && nx.clip.type === 'video' && !nx.rev && nx.clip !== seg.clip && tv > seg.b - 0.7) { nx.prepped = true; try { nx.clip.el.currentTime = nx.src; } catch (e) {} }
      }
      const pct = Math.max(0, t) / TOT * 100;
      $('#barFill').style.width = pct + '%';
      if (record) { const eb = $('#export'); eb.style.setProperty('--p', pct + '%'); eb.querySelector('.lbl').textContent = `جاري التسجيل… ${Math.round(pct)}%`; }
      $('#status').textContent = (record ? 'جاري صنع الفيديو… ' : 'معاينة ') + Math.max(0, t).toFixed(0) + ' / ' + Math.round(TOT) + ' ث' + (record ? ' — ابقَ في هذه الصفحة' : '');
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  try { src.stop(); } catch (e) {}
  extra.forEach(sn => { try { sn.stop(); } catch (e) {} });
  st.clips.forEach(c => c.type === 'video' && c.el.pause());
  [io.intro, io.outro].forEach(m => { if (m && m.el) try { m.el.pause(); } catch (e) {} });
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
  $('#status').textContent = ''; renderClips(); drawFirst(); buildThumbs(); drawWave(); analyseAllClips();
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

/* ---------- learn the editing style of a reference edit (cuts, transitions, colours, rhythm) ---------- */
const TR_NAMES = { punch: 'تكبير سريع', push: 'دفع للأمام', slide: 'انزلاق', whip: 'سحب', dip: 'وميض', flash: 'وميض قوي', dark: 'تعتيم', twist: 'التفاف', glitch: 'غليتش', none: 'قصّ مباشر' };
async function analyseReference(file, onP) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.setAttribute('playsinline', ''); v.src = url;
  await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('تعذّر فتح فيديو المرجع')); });
  const dur = Math.min(v.duration || 0, 75), w = 40, h = 72;
  if (!(dur > 1)) throw new Error('فيديو المرجع قصير جدًا');
  const cn = document.createElement('canvas'); cn.width = w; cn.height = h; const g = cn.getContext('2d', { willReadFrequently: true });
  const frames = [];
  const grab = t => {
    g.drawImage(v, 0, 0, w, h); const d = g.getImageData(0, 0, w, h).data, gray = new Uint8Array(w * h);
    let r = 0, gg = 0, b = 0, l = 0, l2 = 0, sat = 0, cen = 0, cc = 0, cor = 0, cr = 0;
    for (let y = 0, p = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, p++, i += 4) {
      const R = d[i], G = d[i + 1], B = d[i + 2], Y = 0.299 * R + 0.587 * G + 0.114 * B; gray[p] = Y;
      r += R; gg += G; b += B; l += Y; l2 += Y * Y; const mx = Math.max(R, G, B), mn = Math.min(R, G, B); sat += mx ? (mx - mn) / mx : 0;
      if (x > w / 3 && x < 2 * w / 3 && y > h / 3 && y < 2 * h / 3) { cen += Y; cc++; }
      if ((x < 8 || x > w - 9) && (y < 8 || y > h - 9)) { cor += Y; cr++; }
    }
    const n = w * h, ml = l / n;
    frames.push({ t, gray, r: r / n / 255, g: gg / n / 255, b: b / n / 255, l: ml / 255, sd: Math.sqrt(Math.max(0, l2 / n - ml * ml)) / 255, sat: sat / n, vig: (cen / cc - cor / cr) / 255 });
  };
  if (v.requestVideoFrameCallback) {
    await new Promise(res => {
      let last = -1, done = false; const fin = () => { if (!done) { done = true; try { v.pause(); } catch (e) {} res(); } };
      const cb = (now, meta) => { if (meta.mediaTime !== last) { last = meta.mediaTime; grab(meta.mediaTime); onP && onP(Math.min(1, meta.mediaTime / dur)); } if (v.ended || meta.mediaTime >= dur - 0.04) fin(); else v.requestVideoFrameCallback(cb); };
      v.requestVideoFrameCallback(cb); v.onended = fin; v.playbackRate = 2; v.play().catch(fin);
      setTimeout(fin, dur * 700 + 12000);
    });
  } else {
    for (let t = 0; t < dur; t += 1 / 12) { await new Promise(r => { v.onseeked = r; v.currentTime = t; }); grab(t); onP && onP(t / dur); }
  }
  if (frames.length < 8) throw new Error('لم أستطع قراءة إطارات كافية من فيديو المرجع');
  const n = frames.length, diffs = new Float32Array(n);
  for (let i = 1; i < n; i++) { const a = frames[i].gray, b = frames[i - 1].gray, f = frames[i], f0 = frames[i - 1]; let q = 0; for (let p = 0; p < a.length; p++) q += Math.abs(a[p] - b[p]); diffs[i] = q / (a.length * 255) + (Math.abs(f.r - f0.r) + Math.abs(f.g - f0.g) + Math.abs(f.b - f0.b)) / 3; }
  const median = (arr, a, b) => { const x = []; for (let i = Math.max(0, a); i <= Math.min(n - 1, b); i++) x.push(arr[i]); x.sort((p, q) => p - q); return x[x.length >> 1] || 0; };
  // cuts = local maxima of frame difference well above the neighbourhood
  let cands = [];
  for (let i = 2; i < n - 2; i++) {
    const med = median(diffs, i - 8, i + 8);
    if (diffs[i] > Math.max(0.085, 4 * med) && diffs[i] >= diffs[i - 1] && diffs[i] >= diffs[i + 1]) cands.push(i);
  }
  const cuts = []; cands.forEach(i => { const last = cuts[cuts.length - 1]; if (last != null && frames[i].t - frames[last].t < 0.18) { if (diffs[i] > diffs[last]) cuts[cuts.length - 1] = i; } else cuts.push(i); });
  if (!cuts.length) throw new Error('لم أجد قصّات واضحة في فيديو المرجع. جرّب إديت فيه لقطات متعددة.');
  // classify each transition
  const scaleDiff = (A, B, sc) => { let q = 0, c = 0; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const sx = Math.round((x - w / 2) / sc + w / 2), sy = Math.round((y - h / 2) / sc + h / 2); if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue; q += Math.abs(A[sy * w + sx] - B[y * w + x]); c++; } return c ? q / (c * 255) : 1; };
  const shiftDiff = (A, B, dx) => { let q = 0, c = 0; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const sx = x - dx; if (sx < 0 || sx >= w) continue; q += Math.abs(A[y * w + sx] - B[y * w + x]); c++; } return c ? q / (c * 255) : 1; };
  const trans = [], count = {};
  cuts.forEach(i => {
    const bl = []; for (let j = i - 10; j <= i - 4; j++) if (frames[j]) bl.push(frames[j].l); for (let j = i + 4; j <= i + 10; j++) if (frames[j]) bl.push(frames[j].l);
    bl.sort((p, q) => p - q); const base = bl[bl.length >> 1] ?? frames[i].l;
    let mx = -1, mn = 2; for (let j = i - 3; j <= i + 3; j++) if (frames[j]) { mx = Math.max(mx, frames[j].l); mn = Math.min(mn, frames[j].l); }
    let type = 'none';
    if (mx - base > 0.1) type = mx - base > 0.22 ? 'flash' : 'dip';
    else if (base - mn > 0.14) type = 'dark';
    else {
      const A = frames[Math.min(n - 1, i + 1)].gray, B = frames[Math.min(n - 1, i + 4)].gray, d0 = scaleDiff(A, B, 1);
      let bz = 1, bzd = d0; [0.88, 0.92, 0.96, 1.04, 1.08, 1.14, 1.2].forEach(s2 => { const q = scaleDiff(A, B, s2); if (q < bzd) { bzd = q; bz = s2; } });
      let bs = 0, bsd = d0; for (let dx = -12; dx <= 12; dx += 2) { const q = shiftDiff(A, B, dx); if (q < bsd) { bsd = q; bs = dx; } }
      if (d0 > 0.02 && bsd < 0.7 * d0 && Math.abs(bs) >= 4 && bsd <= bzd) type = 'slide';
      else if (d0 > 0.02 && bzd < 0.8 * d0 && bz !== 1) type = bz < 1 ? 'punch' : 'push';
    }
    trans.push(type); count[type] = (count[type] || 0) + 1;
  });
  // per-shot speed (slow motion / speed-up / freeze) and reverse (a shot that plays forward then back over itself)
  const lumD = new Float32Array(n), pd = (a, b) => { const A = frames[a].gray, B = frames[b].gray; let q = 0; for (let p = 0; p < A.length; p++) q += Math.abs(A[p] - B[p]); return q / (A.length * 255); };
  for (let i = 1; i < n; i++) lumD[i] = pd(i, i - 1) / Math.max(1 / 60, frames[i].t - frames[i - 1].t);
  const bnd = [0, ...cuts, n - 1], shotsRaw = [];
  for (let k = 0; k < bnd.length - 1; k++) {
    const i0 = bnd[k] + (k ? 2 : 0), i1 = bnd[k + 1] - (k < bnd.length - 2 ? 2 : 0);
    if (i1 - i0 < 6) { shotsRaw.push(null); continue; }
    const mean = (a, b) => { let q = 0, c = 0; for (let i = Math.max(a, i0 + 1); i <= b; i++) { q += lumD[i]; c++; } return c ? q / c : 0; };
    const th = (i1 - i0) / 3, m3 = [mean(i0, Math.round(i0 + th)), mean(Math.round(i0 + th) + 1, Math.round(i0 + 2 * th)), mean(Math.round(i0 + 2 * th) + 1, i1)];
    let rv = null, best = 1;
    const nearIdx = t => { let lo = 0, hi = n - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (frames[m].t < t) lo = m + 1; else hi = m; } return lo > 0 && Math.abs(frames[lo - 1].t - t) < Math.abs(frames[lo].t - t) ? lo - 1 : lo; };
    for (let p = i0 + 3; p <= i1 - 3; p++) {                // mirror test in TIME (frames may be dropped while analysing), around every possible turning point
      const tp = frames[p].t, Kt = Math.min(0.32, tp - frames[i0].t, frames[i1].t - tp); if (Kt < 0.16) continue;
      let mir = 0; for (let q = 1; q <= 4; q++) mir += pd(nearIdx(tp - Kt * q / 4), nearIdx(tp + Kt * q / 4)); mir /= 4;
      const far = pd(nearIdx(tp - Kt), p);
      if (far > 0.018 && mir < 0.4 * far && mir < 0.12 && mir / far < best) { best = mir / far; rv = { p: Math.max(0.25, Math.min(0.8, (tp - frames[bnd[k]].t) / Math.max(0.2, frames[bnd[k + 1]].t - frames[bnd[k]].t))) }; }
    }
    shotsRaw.push({ m3, all: (m3[0] + m3[1] + m3[2]) / 3, rv });
  }
  const means = shotsRaw.filter(x => x && x.all > 0).map(x => x.all).sort((p, q) => p - q), gmed = means.length ? means[means.length >> 1] : 1;
  /* Speed cannot be measured exactly from pictures alone (a calm scene looks like slow motion), so: an absolute slow/fast call is made only when the motion is extreme,
     and speed RAMPS inside a shot (slow → fast, fast → slow) are read from how the motion changes within that shot, which does not depend on the scene. */
  const shots = shotsRaw.map(x => {
    if (!x) return null;
    const ratio = x.all / gmed, base = ratio < 0.42 ? Math.max(0.3, ratio * 1.2) : ratio > 2.2 ? 1.6 : 1, mn = Math.max(1e-6, x.all);
    const spread = Math.max(...x.m3) / Math.max(1e-6, Math.min(...x.m3));
    const r = x.m3.map(v => spread > 1.7 ? Math.max(0.3, Math.min(1.8, base * (v / mn))) : base), plain = r.every(v => Math.abs(v - 1) < 0.05);
    return { spd: plain ? null : r.map(v => +v.toFixed(2)), rev: x.rv };
  });
  const nSlow = shots.filter(x => x && x.spd && Math.min(...x.spd) < 0.7).length, nFast = shots.filter(x => x && x.spd && Math.max(...x.spd) > 1.25).length, nRev = shots.filter(x => x && x.rev).length;
  // rhythm in beats, using the reference's own soundtrack
  const times = [0, ...cuts.map(i => frames[i].t), Math.min(dur, frames[n - 1].t)];
  let durs = [], bpm = 0, byBeats = false;
  try {
    st.actx = st.actx || new (window.AudioContext || window.webkitAudioContext)();
    const buf = await st.actx.decodeAudioData(await file.arrayBuffer()), an = await analyse(buf);
    const rb = t => Math.round(((t - an.phase) / an.period) * 2) / 2; bpm = an.bpm;
    for (let i = 1; i < times.length - 1; i++) durs.push(Math.max(0.5, rb(times[i]) - (i === 1 ? rb(0) : rb(times[i - 1])) ));
    byBeats = durs.length > 0 && bpm > 60;
  } catch (e) { byBeats = false; }
  if (!byBeats) { bpm = 120; durs = []; for (let i = 1; i < times.length - 1; i++) durs.push(Math.max(0.5, Math.round((times[i] - (i === 1 ? 0 : times[i - 1])) / 0.5 * 2) / 2)); }
  durs = durs.filter(x => x > 0); if (!durs.length) durs = [2];
  // colour look
  const avg = k => frames.reduce((a, f) => a + f[k], 0) / n, sat = avg('sat'), sd = avg('sd'), warm = avg('r') - avg('b'), lum = avg('l'), vig = Math.max(0, avg('vig'));
  const cl = (x, a, b) => Math.max(a, Math.min(b, Math.round(x)));
  const look = { sat: cl((sat - 0.33) / 0.33 * 60, -60, 60), con: cl((sd - 0.2) / 0.2 * 35, -30, 40), warm: cl(warm / 0.1 * 60, -100, 100), bri: cl((lum - 0.42) / 0.2 * 25, -25, 25), vig: cl(vig / 0.2 * 50, 0, 80), bw: sat < 0.07 };
  look.preset = look.bw ? 'bw' : (warm > 0.05 && sat > 0.4) ? 'warm' : warm < -0.04 ? 'night' : sat > 0.5 ? 'stadium' : 'osn';
  const avgShot = durs.reduce((a, b) => a + b, 0) / durs.length;
  const top = Object.entries(count).sort((a, b) => b[1] - a[1]).map(([k, c]) => `${TR_NAMES[k] || k} ${Math.round(c / cuts.length * 100)}%`);
  return { cutTimes: cuts.map(i => +frames[i].t.toFixed(2)), durs, trans, look, bpm, cuts: cuts.length, avgShot, secs: dur, top, byBeats, shots, nSlow, nFast, nRev };
}
async function loadReference(file) {
  const box = $('#refInfo'); box.textContent = 'جاري دراسة الإديت… 0%'; $('#cRef').classList.add('busy');
  try {
    const sty = await analyseReference(file, p => { box.textContent = `جاري دراسة الإديت… ${Math.round(p * 100)}%`; });
    st.style = sty; $('#refName').textContent = file.name;
    box.innerHTML = ''; const rows = [`✓ ${sty.cuts} قصّة في ${Math.round(sty.secs)} ث`, `متوسط اللقطة ${sty.avgShot.toFixed(1)} ضربة · الإيقاع ${Math.round(sty.bpm)} BPM`, 'الانتقالات: ' + (sty.top.join('، ') || 'قصّ مباشر'), `السرعة: سلو موشن في ${sty.nSlow} لقطة، تسريع في ${sty.nFast}` + ` · ريفارس في ${sty.nRev}`, 'الألوان: ' + (sty.look.bw ? 'أبيض وأسود' : (sty.look.warm > 15 ? 'دافئة' : sty.look.warm < -15 ? 'باردة' : 'متوازنة') + (sty.look.sat > 15 ? '، مشبّعة' : sty.look.sat < -15 ? '، باهتة' : ''))];
    rows.forEach(r => { const p = document.createElement('div'); p.textContent = r; box.append(p); });
    $('#refTools').hidden = false; $('#cRef').classList.add('has');
    applyLook(sty.look); banner('تعلّم التطبيق أسلوب الإديت وطبّق ألوانه. اضغط «من البداية» لترى النتيجة. يمكنك تعديل أي شيء بعدها.', 'info');
    if (st.music && st.clips.length) drawWave();
  } catch (e) { st.style = null; box.textContent = ''; banner('تعذّرت دراسة الفيديو المرجعي: ' + (e.message || e), 'warn'); }
  $('#cRef').classList.remove('busy'); refreshButtons();
}
function applyLook(l) {
  const set = (id, v) => { $('#' + id).value = v; };
  set('adjSat', l.sat); set('adjCon', l.con); set('adjWarm', l.warm); set('adjBri', l.bri); set('adjVig', l.vig);
  st.filter = l.preset; document.querySelectorAll('#vfilters .pr').forEach(b => b.classList.toggle('on', b.dataset.k === l.preset));
  syncOut(); readAdj(); if (!st.running) drawFirst();
}
function resetAdj() { ['adjBri', 'adjCon', 'adjSat', 'adjWarm', 'adjSharp', 'adjVig', 'adjGrain'].forEach(id => { $('#' + id).value = 0; }); $('#auto').checked = true; syncOut(); readAdj(); if (!st.running) drawFirst(); }
function readAdj() {
  const g = id => +$('#' + id).value, auto = $('#auto').checked;
  const b = 1 + g('adjBri') / 100, c = (1 + g('adjCon') / 100) * (auto ? 1.05 : 1), s2 = (1 + g('adjSat') / 100) * (auto ? 1.06 : 1), sharp = g('adjSharp') / 100 * 0.8 + (auto ? 0.3 : 0);
  st.adj = { css: `brightness(${b.toFixed(3)}) contrast(${c.toFixed(3)}) saturate(${s2.toFixed(3)})` + (sharp > 0.01 ? ' url(#osnSharp)' : ''), warm: g('adjWarm') / 100, vig: g('adjVig') / 100, grain: g('adjGrain') / 100, shake: $('#shake').checked, ramp: $('#ramp').checked };
  const cm = $('#osnConv'); if (cm) { const a = sharp; cm.setAttribute('kernelMatrix', `0 ${-a} 0 ${-a} ${1 + 4 * a} ${-a} 0 ${-a} 0`); }
}

/* ---------- find the best moments inside every video (sharp, moving, well exposed) ---------- */
async function analyseClip(c, onP) {
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.setAttribute('playsinline', ''); v.src = c.url;
  await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('video')); });
  const dur = Math.min(c.dur, 120), w = 64, h = 112, cn = document.createElement('canvas'); cn.width = w; cn.height = h;
  const g = cn.getContext('2d', { willReadFrequently: true }), S = []; let prev = null, lastT = -1;
  const grab = t => {
    if (t - lastT < 0.12) return; lastT = t;
    g.drawImage(v, 0, 0, w, h); const d = g.getImageData(0, 0, w, h).data, gray = new Float32Array(w * h); let l = 0;
    for (let p = 0, i = 0; p < w * h; p++, i += 4) { gray[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; l += gray[p]; }
    let sh = 0, cnt = 0; for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const p = y * w + x, lap = 4 * gray[p] - gray[p - 1] - gray[p + 1] - gray[p - w] - gray[p + w]; sh += lap * lap; cnt++; }
    let mo = 0, sx = 0, sc = 0; if (prev) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = y * w + x, df = Math.abs(gray[p] - prev[p]); mo += df; if (df > 22) { sx += x; sc++; } }
    S.push({ t, l: l / (w * h) / 255, sh: sh / cnt, mo: prev ? mo / (w * h) / 255 : 0, cx: sc > 8 ? sx / sc / w : 0.5 }); prev = gray;
  };
  if (v.requestVideoFrameCallback) {
    await new Promise(res => {
      let done = false; const fin = () => { if (!done) { done = true; try { v.pause(); } catch (e) {} res(); } };
      const cb = (now, meta) => { grab(meta.mediaTime); onP && onP(Math.min(1, meta.mediaTime / dur)); if (v.ended || meta.mediaTime >= dur - 0.05) fin(); else v.requestVideoFrameCallback(cb); };
      v.requestVideoFrameCallback(cb); v.onended = fin; v.playbackRate = Math.min(8, Math.max(2, dur > 30 ? 6 : 4)); v.play().catch(fin);
      setTimeout(fin, dur * 400 + 15000);
    });
  } else { for (let t = 0; t < dur; t += 0.25) { await new Promise(r => { v.onseeked = r; v.currentTime = t; }); grab(t); onP && onP(t / dur); } }
  if (S.length < 4) return;
  const maxSh = Math.max(...S.map(x => x.sh)) || 1, meanL = S.reduce((a, x) => a + x.l, 0) / S.length, len = Math.min(1.4, dur), wins = [];
  for (let a = 0; a + len <= dur + 1e-6; a += 0.25) {
    const m = S.filter(x => x.t >= a && x.t < a + len); if (m.length < 2) continue;
    const av = k => m.reduce((p, x) => p + x[k], 0) / m.length, pk = m.reduce((p, x) => x.mo > p.mo ? x : p, m[0]);
    const sharpN = av('sh') / maxSh, moN = Math.min(1, av('mo') / 0.09), L = av('l'), expo = 1 - Math.min(1, Math.abs(L - 0.45) * 2.2);
    let score = 0.42 * sharpN + 0.38 * moN + 0.2 * expo; if (L < 0.07 || L > 0.96) score *= 0.2;
    wins.push({ start: a, len, peak: pk.t, pm: Math.min(1, pk.mo / 0.06), cx: av('cx'), score });
  }
  wins.sort((p, q) => q.score - p.score);
  const picked = []; for (const wv of wins) { if (picked.length >= 8) break; if (picked.every(p => Math.abs(p.start - wv.start) >= 1.4)) picked.push(wv); }
  c.moments = picked; c.autoB = Math.max(0.85, Math.min(1.25, 0.46 / Math.max(0.05, meanL))); c.analyzed = true;
}
async function analyseAllClips() {
  if (st.analyzing) return; st.analyzing = true;
  try {
    for (let i = 0; i < st.clips.length; i++) {
      const c = st.clips[i]; if (c.type !== 'video' || c.analyzed || c.failed) continue;
      const vids = st.clips.filter(x => x.type === 'video'), idx = vids.indexOf(c) + 1;
      try { await analyseClip(c, p => { $('#dirInfo').textContent = `جاري تحليل أفضل اللقطات… فيديو ${idx}/${vids.length} (${Math.round(p * 100)}%)`; }); } catch (e) { c.failed = true; }
    }
  } finally { st.analyzing = false; }
  const vids = st.clips.filter(x => x.type === 'video'), ok = vids.filter(x => x.analyzed), mm = ok.reduce((a, x) => a + x.moments.length, 0);
  $('#dirInfo').textContent = vids.length ? `✓ حلّلت ${ok.length} فيديو ووجدت ${mm} لقطة مميزة` : (st.clips.length ? 'الصور ستُوزَّع بحركة تقريب سينمائية.' : '');
  $('#dirTag').textContent = ok.length ? `${mm} لقطة` : ''; $('#dirTag').classList.toggle('ok', ok.length > 0);
  if (st.music && st.clips.length) drawWave();
  if (st.clips.some(x => x.type === 'video' && !x.analyzed && !x.failed)) analyseAllClips();
}
/* the "director": best moments go to the strongest beats, action lands on the cut, slow-motion on the biggest hits */
function applyDirector(segs, beats, amount) {
  const cand = [];
  st.clips.forEach(c => {
    if (c.type === 'video') (c.moments && c.moments.length ? c.moments : [{ start: 0, len: Math.min(1.4, c.dur), peak: Math.min(.5, c.dur / 2), pm: 0.3, cx: 0.5, score: 0.3 }]).forEach(m => cand.push({ c, m, score: m.score, used: 0 }));
    else cand.push({ c, m: null, score: 0.42, used: 0 });
  });
  if (!cand.length) return;
  const beatE = t => { let e = 0.6; for (const b of beats) { if (b.t <= t + 0.05) e = b.e; else break; } return e; };
  const energy = segs.map(sg => beatE(sg.a)), order = segs.map((_, i) => i).sort((p, q) => energy[q] - energy[p] || p - q);
  const picks = [], floor = amount === 'strong' ? 0.25 : 0.42, eThr = amount === 'strong' ? 0.55 : 0.8;
  order.forEach((i, rank) => {
    const sg = segs[i], d = sg.b - sg.a, prevClip = segs[i - 1] && segs[i - 1].clip, prevPick = picks[i - 1];
    let best = null, bs = -1;
    cand.forEach(x => { let sc = x.score - 0.45 * x.used - (x.c === prevClip ? 0.25 : 0) - (prevPick === x ? 1 : 0) + Math.random() * 0.04; if (x.c.type === 'image' && energy[i] > 0.9) sc -= 0.2; if (sc > bs) { bs = sc; best = x; } });
    best.used++; picks[i] = best; const c = best.c; sg.clip = c;
    if (c.type === 'video') {
      const m = best.m, slow = !sg.rev && (!!sg.spd || (amount !== 'off' && d >= 0.7 && m.pm >= 0.5 && energy[i] >= eThr && c.dur > 2.2));
      sg.fx = c.w > c.h * 0.9 ? m.cx : null;
      if (slow) {
        if (!sg.spd) sg.prof = { floor }; else sg.prof = {};
        const span = consumed(sg, d, 1), hit = consumed(sg, d, 0.46);
        sg.src = Math.max(0, Math.min(c.dur - span - 0.05, m.peak - hit));
      } else sg.src = Math.max(0, Math.min(c.dur - d - 0.05, m.peak - d * 0.4));
      if (!(sg.src >= 0)) sg.src = 0;
    }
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
function syncOut() { document.querySelectorAll('.rng').forEach(l => { const i = l.querySelector('input'), o = l.querySelector('output'); if (o) o.textContent = i.id === 'start' ? (+i.value).toFixed(1) + ' ث' : i.id === 'sync' ? (i.value > 0 ? '+' : '') + i.value + ' ms' : i.id.startsWith('adj') && i.id !== 'adjSharp' && i.id !== 'adjVig' && i.id !== 'adjGrain' ? (i.value > 0 ? '+' : '') + i.value : i.value + '%'; }); }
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
  buildFilters(); buildSegs(); setRes(); syncOut(); readAdj(); drawFirst(); initInstall(); refreshButtons();
  $('#fxNote').textContent = HAS_CTX_FILTER ? '' : 'هذا المتصفح (غالبًا Safari) لا يدعم فلاتر الفيديو الكاملة، ستظهر ألوان الفلتر فقط. للحصول على أفضل نتيجة استعمل Chrome على أندرويد.';
  if (!(window.MediaRecorder && HTMLCanvasElement.prototype.captureStream)) banner('هذا المتصفح لا يدعم تسجيل الفيديو. افتح التطبيق من Chrome على أندرويد أو الحاسوب.', 'warn');
  $('#music').addEventListener('change', e => { if (e.target.files[0]) loadMusic(e.target.files[0]); e.target.value = ''; });
  $('#clips').addEventListener('change', e => { addClips([...e.target.files]); e.target.value = ''; });
  $('#clipClear').addEventListener('click', () => { st.clips = []; renderClips(); drawFirst(); $('#dirInfo').textContent = ''; $('#dirTag').textContent = ''; });
  document.querySelectorAll('input[type=range]').forEach(i => i.addEventListener('input', () => { syncOut(); if (!st.running) drawFirst(); }));
  ['start', 'len', 'every', 'tempo', 'mode', 'trans', 'shuffle'].forEach(id => $('#' + id).addEventListener('input', () => { if (st.music && st.clips.length) drawWave(); }));
  { const w = $('#wave'), pick = e => { const r = w.getBoundingClientRect(), x = (e.clientX - r.left) / r.width; const s = $('#start'); s.value = Math.max(0, Math.min(+s.max, Math.round(x * st.music.duration * 2) / 2)); s.dispatchEvent(new Event('input', { bubbles: true })); };
    let down = false; w.addEventListener('pointerdown', e => { down = true; w.setPointerCapture(e.pointerId); pick(e); }); w.addEventListener('pointermove', e => { if (down) pick(e); }); w.addEventListener('pointerup', () => { down = false; }); }
  $('#installBtn').addEventListener('click', () => buzz(8));
  $('#introFile').addEventListener('change', e => { if (e.target.files[0]) setCustomIntro(e.target.files[0]); e.target.value = ''; });
  $('#outroFile').addEventListener('change', e => { if (e.target.files[0]) setCustomOutro(e.target.files[0]); e.target.value = ''; });
  $('#ioReset').addEventListener('click', resetIO);
  loadDefaultIO();
  ['adjBri', 'adjCon', 'adjSat', 'adjWarm', 'adjSharp', 'adjVig', 'adjGrain', 'auto', 'shake', 'ramp'].forEach(id => $('#' + id).addEventListener('input', () => { readAdj(); if (!st.running) drawFirst(); }));
  $('#adjReset').addEventListener('click', resetAdj);
  $('#ref').addEventListener('change', e => { if (e.target.files[0]) loadReference(e.target.files[0]); e.target.value = ''; });
  $('#refClear').addEventListener('click', () => { st.style = null; $('#refInfo').textContent = ''; $('#refName').textContent = 'اختر فيديو الإديت المرجعي'; $('#refTools').hidden = true; $('#cRef').classList.remove('has'); if (st.music && st.clips.length) drawWave(); });
  ['director', 'slow', 'refSpeed', 'refRev', 'refTime', 'rewind'].forEach(id => $('#' + id).addEventListener('input', () => { if (st.music && st.clips.length) drawWave(); }));
  $('#useRef').addEventListener('input', () => { if (st.music && st.clips.length) drawWave(); });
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
