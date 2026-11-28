'use strict';
/* OSN Video Studio: cuts photos/videos on the beat of a song, adds filters, records the result in the browser. */
const $ = (s, r = document) => r.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function banner(msg, kind) {
  const h = $('#osnBanner'); if (!h) return;
  const p = document.createElement('p'); p.className = kind || 'error'; p.textContent = msg;
  const x = document.createElement('button'); x.textContent = '×'; x.onclick = () => p.remove();
  p.append(x); h.append(p);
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

const st = { clips: [], music: null, filter: 'osn', running: null, actx: null, thumbSrc: null };
const cv = $('#stage'), ctx = cv.getContext('2d');
const logoImg = new Image(); logoImg.src = 'crest.png';

/* ---------- audio analysis: tempo + beat grid ---------- */
async function analyse(buf) {
  const sr = buf.sampleRate, n = buf.length, ch = buf.numberOfChannels, mono = new Float32Array(n);
  for (let c = 0; c < ch; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i] / ch; }
  const hop = 512, frames = Math.floor(n / hop), fps = sr / hop, e = new Float32Array(frames);
  let lp = 0; const a = 0.06;                       // one-pole low-pass (~400 Hz): kick drum / bass energy
  for (let f = 0; f < frames; f++) {
    let s = 0; for (let i = f * hop, end = i + hop; i < end; i++) { lp += a * (mono[i] - lp); s += lp * lp; }
    e[f] = Math.log(1 + 1000 * Math.sqrt(s / hop));
    if ((f & 4095) === 0) await sleep(0);
  }
  const flux = new Float32Array(frames);
  for (let f = 1; f < frames; f++) flux[f] = Math.max(0, e[f] - e[f - 1]);
  // tempo: autocorrelation of the onset curve, 70-170 BPM
  let best = 0, bestLag = Math.round(fps * 60 / 120);
  const lo = Math.round(fps * 60 / 170), hi = Math.round(fps * 60 / 70), lim = Math.min(frames, Math.round(fps * 90));
  for (let lag = lo; lag <= hi; lag++) {
    let s = 0; for (let i = lag; i < lim; i++) s += flux[i] * flux[i - lag];
    const bpm = 60 * fps / lag; s *= (bpm >= 85 && bpm <= 150) ? 1.1 : 1;
    if (s > best) { best = s; bestLag = lag; }
  }
  const P = bestLag, bpm = 60 * fps / P;
  // phase of the grid
  let bo = 0, bs = -1;
  for (let o = 0; o < P; o++) { let s = 0; for (let k = o; k < frames; k += P) s += flux[k] + 0.5 * (flux[k - 1] || 0) + 0.5 * (flux[k + 1] || 0); if (s > bs) { bs = s; bo = o; } }
  const grid = []; for (let k = bo; k < frames; k += P) grid.push(k / fps);
  // real onset peaks
  const peaks = [], w = Math.round(fps * 0.5);
  for (let f = 2; f < frames - 2; f++) {
    if (flux[f] < flux[f - 1] || flux[f] < flux[f + 1]) continue;
    let m = 0, c = 0; for (let j = Math.max(0, f - w); j < Math.min(frames, f + w); j++) { m += flux[j]; c++; }
    if (flux[f] > 1.6 * m / c + 0.02 && (!peaks.length || f / fps - peaks[peaks.length - 1] > 0.25)) peaks.push(f / fps);
  }
  return { bpm, grid, peaks, duration: buf.duration };
}

async function loadMusic(file) {
  $('#musicName').textContent = file.name; $('#info').textContent = 'جاري تحليل الإيقاع…';
  try {
    st.actx = st.actx || new (window.AudioContext || window.webkitAudioContext)();
    const buf = await st.actx.decodeAudioData(await file.arrayBuffer());
    const an = await analyse(buf);
    st.music = { buf, ...an, name: file.name };
    $('#info').textContent = `✓ المدة ${Math.round(buf.duration)} ث · الإيقاع التقريبي ${Math.round(an.bpm)} ضربة/دقيقة`;
    const s = $('#start'); s.max = Math.max(0, Math.floor(buf.duration - 5)); s.value = 0; syncOut(); $('#musicOpts').hidden = false;
    refreshButtons(); drawFirst();
  } catch (e) {
    st.music = null; $('#info').textContent = '';
    banner('تعذّر قراءة الأغنية: ' + (e.message || e) + '. جرّب ملف mp3 أو m4a، أو فيديو يحتوي الأغنية.', 'warn');
  }
}

/* ---------- timeline ---------- */
function plan() {
  const m = st.music, S = +$('#start').value, len = Math.min(+$('#len').value, m.duration - S), every = +$('#every').value;
  const list = $('#mode').value === 'peaks' ? m.peaks : m.grid;
  const end = S + len, cuts = [S];
  let idx = 0;
  for (let i = 0; i < list.length; i++) { if (list[i] > S + 0.35) { idx++; if ((idx - 1) % every === 0 && list[i] < end - 0.35) cuts.push(list[i]); } }
  cuts.push(end);
  const order = st.clips.map((_, i) => i);
  if ($('#shuffle').checked) for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  const used = st.clips.map(() => 0), segs = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const ci = order[i % order.length], c = st.clips[ci], d = cuts[i + 1] - cuts[i];
    let src = 0;
    if (c.type === 'video' && c.dur > d) { src = used[ci]; if (src + d > c.dur) src = 0; used[ci] = src + d; }
    segs.push({ a: cuts[i] - S, b: cuts[i + 1] - S, clip: c, src, prepped: false });
  }
  return { S, T: len, segs };
}

/* ---------- drawing ---------- */
function drawMedia(media, mw, mh, W, H, zoom) {
  const sc = Math.max(W / mw, H / mh) * zoom, dw = mw * sc, dh = mh * sc;
  ctx.drawImage(media, (W - dw) / 2, (H - dh) / 2, dw, dh);
}
function drawFx(g, W, H, k) {
  const spec = FILTERS[st.filter] || FILTERS.none;
  if (spec.tint) { g.save(); g.globalCompositeOperation = spec.tint[1]; g.globalAlpha = spec.tint[2] * k; g.fillStyle = spec.tint[0]; g.fillRect(0, 0, W, H); g.restore(); }
  if (spec.vig) {
    const gr = g.createRadialGradient(W / 2, H / 2, Math.min(W, H) * .35, W / 2, H / 2, Math.max(W, H) * .75);
    gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, `rgba(0,0,0,${spec.vig * k})`);
    g.fillStyle = gr; g.fillRect(0, 0, W, H);
  }
}
/* draws the media with the chosen filter; t is the time inside the video, plan the current plan */
function drawFrame(pl, t) {
  const W = cv.width, H = cv.height, k = +$('#vint').value / 100, spec = FILTERS[st.filter] || FILTERS.none;
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  let seg = pl.segs.find(s => t >= s.a && t < s.b) || pl.segs[pl.segs.length - 1];
  const dt = t - seg.a, segLen = seg.b - seg.a, c = seg.clip;
  const pulse = $('#pulse').checked ? 1 + 0.07 * Math.max(0, 1 - dt / 0.22) : 1;
  const kb = c.type === 'image' ? 1 + 0.1 * Math.min(1, dt / Math.max(segLen, .5)) : 1;
  ctx.save();
  ctx.translate(W / 2, H / 2); ctx.scale(pulse, pulse); ctx.translate(-W / 2, -H / 2);
  const useF = HAS_CTX_FILTER && spec.css && k > 0;
  try {
    if (!useF || k < 1) drawMedia(c.el, c.w, c.h, W, H, kb);          // unfiltered base (blended when intensity < 100)
    if (useF) { ctx.filter = spec.css; ctx.globalAlpha = k; drawMedia(c.el, c.w, c.h, W, H, kb); ctx.filter = 'none'; ctx.globalAlpha = 1; }
  } catch (e) { /* video not ready yet */ }
  ctx.restore();
  drawFx(ctx, W, H, k);
  if ($('#pulse').checked && dt < 0.12) { ctx.globalAlpha = 0.3 * (1 - dt / 0.12); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H); ctx.globalAlpha = 1; }
  // overlays
  if ($('#logo').checked && logoImg.complete && logoImg.naturalWidth) { const lw = W * 0.18, lh = lw * logoImg.naturalHeight / logoImg.naturalWidth; ctx.globalAlpha = .92; ctx.drawImage(logoImg, W * 0.04, H * 0.035, lw, lh); ctx.globalAlpha = 1; }
  const title = $('#title').value.trim();
  if (title && t < 3) {
    const a = Math.min(1, t / .4, (3 - t) / .5); ctx.globalAlpha = Math.max(0, a);
    ctx.font = `900 ${Math.round(W * 0.075)}px Cairo, Anton, sans-serif`; ctx.textAlign = 'center'; ctx.fillStyle = '#fff'; ctx.shadowColor = '#000c'; ctx.shadowBlur = 14;
    ctx.fillText(title, W / 2, H * 0.82, W * 0.9); ctx.shadowBlur = 0; ctx.globalAlpha = 1;
  }
  const endLen = 1.6;
  if ($('#endcard').checked && t > pl.T - endLen) {
    const a = Math.min(1, (t - (pl.T - endLen)) / .6);
    ctx.globalAlpha = a * .85; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); ctx.globalAlpha = a;
    if (logoImg.naturalWidth) { const lw = W * 0.42, lh = lw * logoImg.naturalHeight / logoImg.naturalWidth; ctx.drawImage(logoImg, (W - lw) / 2, H * 0.34, lw, lh); }
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.font = `900 ${Math.round(W * 0.06)}px Anton, Cairo, sans-serif`;
    ctx.fillText('OLYMPIC SPORTS NEDROMA', W / 2, H * 0.34 + (W * 0.42) * (logoImg.naturalHeight / (logoImg.naturalWidth || 1)) + W * 0.1, W * 0.9);
    ctx.globalAlpha = 1;
  }
  return seg;
}
function drawFirst() {
  if (!st.clips.length) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cv.width, cv.height); return; }
  const c = st.clips[0];
  const pl = { T: 1e9, segs: [{ a: 0, b: 1e9, clip: c, src: 0 }] };
  if (c.type === 'video') { try { c.el.currentTime = Math.min(0.1, c.dur / 2); } catch (e) {} }
  drawFrame(pl, 0);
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
  const run = { stop: false }; st.running = run; refreshButtons();
  const src = actx.createBufferSource(); src.buffer = st.music.buf;
  const gain = actx.createGain(); src.connect(gain);
  let rec = null, chunks = [], dest = null, mime = '';
  if (record) {
    dest = actx.createMediaStreamDestination(); gain.connect(dest);
    const stream = cv.captureStream(30); dest.stream.getAudioTracks().forEach(t => stream.addTrack(t));
    mime = pickMime();
    rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 7e6, audioBitsPerSecond: 192e3 } : undefined);
    rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.start(500);
  } else gain.connect(actx.destination);
  let wake = null; try { wake = await navigator.wakeLock.request('screen'); } catch (e) {}
  const t0 = actx.currentTime + 0.25;
  gain.gain.setValueAtTime(1, t0); gain.gain.setValueAtTime(1, t0 + pl.T - 1); gain.gain.linearRampToValueAtTime(0, t0 + pl.T);
  src.start(t0, pl.S, pl.T + 0.1);
  let cur = -1;
  $('#stop').hidden = false; $('#play').hidden = true; $('#result').hidden = record ? true : $('#result').hidden;
  $('#barFill').style.width = '0';
  await new Promise(resolve => {
    const tick = () => {
      if (run.stop) return resolve();
      const t = actx.currentTime - t0;
      if (t >= pl.T) return resolve();
      const tt = Math.max(0, t), seg = drawFrame(pl, tt), si = pl.segs.indexOf(seg);
      if (si !== cur) {
        if (cur >= 0 && pl.segs[cur].clip.type === 'video' && pl.segs[cur].clip !== seg.clip) pl.segs[cur].clip.el.pause();
        cur = si;
        if (seg.clip.type === 'video') { const v = seg.clip.el; if (!seg.prepped) { try { v.currentTime = seg.src; } catch (e) {} } v.play().catch(() => {}); }
      }
      const nx = pl.segs[si + 1];
      if (nx && !nx.prepped && nx.clip.type === 'video' && nx.clip !== seg.clip && tt > seg.b - 0.6) { nx.prepped = true; try { nx.clip.el.currentTime = nx.src; } catch (e) {} }
      $('#barFill').style.width = (Math.max(0, t) / pl.T * 100) + '%';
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
    if (!run.stop && chunks.length) blob = new Blob(chunks, { type: (rec.mimeType || mime || 'video/webm').split(';')[0] });
  }
  st.running = null; $('#stop').hidden = true; $('#play').hidden = false; refreshButtons(); drawFirst();
  if (record && blob) showResult(blob);
  else $('#status').textContent = run.stop ? 'أُوقف.' : '';
  if (!record) $('#barFill').style.width = '0';
}

let outUrl = null, outFile = null;
function showResult(blob) {
  const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
  outFile = new File([blob], `OSN_video.${ext}`, { type: blob.type });
  if (outUrl) URL.revokeObjectURL(outUrl); outUrl = URL.createObjectURL(blob);
  const v = $('#outVideo'); v.src = outUrl; $('#result').hidden = false;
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
  $('#status').textContent = ''; renderClips(); drawFirst(); buildThumbs();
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

/* ---------- UI ---------- */
function syncOut() { document.querySelectorAll('.rng').forEach(l => { const i = l.querySelector('input'), o = l.querySelector('output'); if (o) o.textContent = i.id === 'start' ? (+i.value).toFixed(1) + ' ث' : i.value + '%'; }); }
function refreshButtons() {
  const ok = !!(st.music && st.clips.length), busy = !!st.running;
  $('#play').disabled = !ok || busy; $('#export').disabled = !ok || busy;
}
function init() {
  buildFilters(); setRes(); syncOut(); drawFirst();
  $('#fxNote').textContent = HAS_CTX_FILTER ? '' : 'هذا المتصفح (غالبًا Safari) لا يدعم فلاتر الفيديو الكاملة، ستظهر ألوان الفلتر فقط. للحصول على أفضل نتيجة استعمل Chrome على أندرويد.';
  if (!(window.MediaRecorder && HTMLCanvasElement.prototype.captureStream)) banner('هذا المتصفح لا يدعم تسجيل الفيديو. افتح التطبيق من Chrome على أندرويد أو الحاسوب.', 'warn');
  $('#music').addEventListener('change', e => { if (e.target.files[0]) loadMusic(e.target.files[0]); e.target.value = ''; });
  $('#clips').addEventListener('change', e => { addClips([...e.target.files]); e.target.value = ''; });
  $('#clipClear').addEventListener('click', () => { st.clips = []; renderClips(); drawFirst(); });
  document.querySelectorAll('input[type=range]').forEach(i => i.addEventListener('input', () => { syncOut(); if (!st.running) drawFirst(); }));
  ['pulse', 'logo', 'endcard', 'title'].forEach(id => $('#' + id).addEventListener('input', () => { if (!st.running) drawFirst(); }));
  $('#res').addEventListener('change', () => { setRes(); drawFirst(); });
  $('#play').addEventListener('click', () => run(false));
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
