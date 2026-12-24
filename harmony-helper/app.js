/* Harmony Helper — UI v2 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const MAX_SEC = 180;
  const MAX_BYTES = 450 * 1024 * 1024;
  const VOICE_COLORS = { up3: '--h1', up5: '--h2', down3: '--h3', down6: '--h4', down8: '--h5' };
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

  let ctx = null, lead = null, analysis = null, harm = [], playing = null, renderId = 0, cursor = 0;
  let style = 'voice', impulse = null, nodes = null;
  const worker = new Worker('worker.js?v=2');

  function audioCtx() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  function setSession(type) { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (e) { /* */ } }
  const fmt = (s) => { s = Math.max(0, s); return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0'); };
  function status(text, cls) { const el = $('inputStatus'); el.textContent = text; el.className = 'status' + (cls ? ' ' + cls : ''); }
  const enable = (id, on) => $(id).classList.toggle('off', !on);
  const flats = () => DSP.usesFlats(+$('selTonic').value, $('selMode').value);

  // ---------- settings UI ----------
  DSP.NOTE_SHARP.forEach((n, i) => {
    const o = document.createElement('option');
    o.value = i; o.textContent = n === DSP.NOTE_FLAT[i] ? n : n + '/' + DSP.NOTE_FLAT[i];
    $('selTonic').appendChild(o);
  });
  Object.entries(DSP.VOICES).forEach(([k, v]) => {
    const b = document.createElement('button');
    b.className = 'chip' + (k === 'up3' ? ' on' : '');
    b.dataset.voice = k;
    b.innerHTML = `<i style="background:var(${VOICE_COLORS[k]})"></i>${v.label}`;
    b.onclick = () => {
      b.classList.toggle('on');
      if (!selectedVoices().length) b.classList.add('on');
      render();
    };
    $('voices').appendChild(b);
  });
  const selectedVoices = () => [...$('voices').querySelectorAll('.chip.on')].map((b) => b.dataset.voice);

  // ---------- input ----------
  let rec = null;
  $('btnRecord').addEventListener('click', async () => {
    if (rec) { rec.stop(); return; }
    stop(); audioCtx(); setSession('play-and-record');
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch (e) { status('เปิดไมค์ไม่ได้ ลองอนุญาตไมค์ในเบราว์เซอร์', 'err'); return; }
    const types = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
    const mimeType = window.MediaRecorder && types.find((t) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t));
    let mr;
    try { mr = new MediaRecorder(stream, mimeType ? { mimeType } : undefined); }
    catch (e) { status('เบราว์เซอร์นี้อัดเสียงไม่ได้ ลองเลือกไฟล์แทน', 'err'); stream.getTracks().forEach((t) => t.stop()); return; }
    const chunks = [], t0 = Date.now();
    const timer = setInterval(() => {
      const s = (Date.now() - t0) / 1000;
      $('recLabel').textContent = 'หยุด ' + fmt(s);
      if (s >= MAX_SEC) mr.stop();
    }, 250);
    mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    mr.onstop = async () => {
      clearInterval(timer); stream.getTracks().forEach((t) => t.stop());
      rec = null; $('btnRecord').classList.remove('on'); $('recLabel').textContent = 'อัดใหม่';
      setSession('playback');
      const blob = new Blob(chunks, { type: mr.mimeType || mimeType || 'audio/mp4' });
      await loadArrayBuffer(await blob.arrayBuffer(), 'เสียงที่อัด', false);
    };
    mr.start(250); rec = mr;
    $('btnRecord').classList.add('on'); $('recLabel').textContent = 'หยุด 0:00';
    status('กำลังอัด… ร้องท่อนหลักได้เลย แล้วกดหยุด');
  });

  $('fileInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    stop(); audioCtx();
    const isVideo = /^video\//.test(f.type) || /\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name);
    if (f.size > MAX_BYTES) { status('ไฟล์ใหญ่เกินไป (เกิน 450 MB) ลองตัดคลิปให้สั้นลงก่อน', 'err'); return; }
    status(isVideo ? 'กำลังดึงเสียงจากคลิป…' : 'กำลังเปิดไฟล์…');
    let ab;
    try { ab = await f.arrayBuffer(); } catch (err) { status('เปิดไฟล์นี้ไม่ได้', 'err'); return; }
    await loadArrayBuffer(ab, f.name, isVideo);
  });

  function decode(ab) {
    const c = audioCtx();
    return new Promise((res, rej) => { const p = c.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); });
  }

  async function loadArrayBuffer(ab, name, isVideo) {
    let buf;
    try { buf = await decode(ab); }
    catch (e) {
      status(isVideo
        ? 'ดึงเสียงจากคลิปนี้ไม่ได้ ลองคลิป .mp4 หรือ .mov จากกล้องมือถือ หรือแปลงเป็นไฟล์เสียงก่อน'
        : 'เปิดไฟล์เสียงนี้ไม่ได้ ลองไฟล์ .m4a .mp3 หรือ .wav', 'err');
      return;
    }
    const fs = buf.sampleRate, len = Math.min(buf.length, Math.floor(MAX_SEC * fs));
    const nCh = Math.min(2, buf.numberOfChannels);
    const chans = [];
    let peak = 0;
    for (let c = 0; c < nCh; c++) {
      const d = buf.getChannelData(c).slice(0, len);
      for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(d[i]));
      chans.push(d);
    }
    if (peak < 1e-4) { status('ไฟล์นี้ไม่มีเสียง', 'err'); return; }
    const g = 0.9 / peak;
    chans.forEach((d) => { for (let i = 0; i < len; i++) d[i] *= g; });
    lead = ctx.createBuffer(nCh, len, fs);
    chans.forEach((d, c) => lead.getChannelData(c).set(d));
    harm = []; analysis = null; renderId++; cursor = 0;
    enable('cardPlay', false); enable('cardSettings', false);
    $('rollEmpty').style.display = 'grid';
    const cut = buf.length > len ? ' (ใช้ 3 นาทีแรก)' : '';
    status(`${name} · ${fmt(len / fs)}${cut} · กำลังฟังโน้ต…`);
    worker.postMessage({ type: 'analyze', channels: chans.map((d) => d.slice()), sampleRate: fs });
  }

  // ---------- worker ----------
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'progress') status(m.text);
    else if (m.type === 'error') status('มีปัญหา: ' + m.text, 'err');
    else if (m.type === 'analyzed') {
      analysis = m;
      if (m.voicedFrames < 20) { status('ไม่เจอเสียงร้องที่ชัดพอ ลองอัดใกล้ไมค์ขึ้น หรือร้องดังขึ้นอีกนิด', 'err'); return; }
      $('optMusic').checked = m.music;
      $('musicNote').textContent = m.music ? 'เจอเสียงดนตรีปน เลยเปิดให้อัตโนมัติ' : 'ใช้เมื่อมีกีตาร์หรือเพลงปนอยู่';
      const best = m.keys[0];
      $('selTonic').value = best.tonic; $('selMode').value = best.mode;
      showKeyGuess();
      enable('cardSettings', true);
      render();
    } else if (m.type === 'rendered') {
      if (m.id !== renderId) return;
      harm = m.out.map((o) => {
        const b = ctx.createBuffer(1, o.samples.length, lead.sampleRate);
        b.getChannelData(0).set(o.samples);
        return { voice: o.voice, buffer: b, notes: o.notes };
      });
      const n = analysis.notes.filter((x) => x.end - x.start >= 8).length;
      status(`พร้อมแล้ว · เจอ ${n} โน้ต${analysis.music ? ' · มีดนตรีปน' : ''} · กด ▶ ฟังได้เลย`, 'ok');
      enable('cardPlay', true);
      $('rollEmpty').style.display = 'none';
      $('tDur').textContent = fmt(lead.duration);
      drawRoll(); drawNoteList();
      if (pendingPlay) { pendingPlay = false; play(cursor); }
    }
  };

  const keyLabel = (k) => DSP.pcName(k.tonic, DSP.usesFlats(k.tonic, k.mode)) + (k.mode === 'major' ? '' : 'm');
  function showKeyGuess() {
    const el = $('keyGuess');
    el.textContent = 'เดาว่า ' + keyLabel(analysis.keys[0]) + ' · หรือ';
    analysis.keys.slice(1).forEach((k) => {
      const b = document.createElement('button');
      b.textContent = keyLabel(k);
      b.onclick = () => { $('selTonic').value = k.tonic; $('selMode').value = k.mode; render(); };
      el.appendChild(b);
    });
  }

  let pendingPlay = false;
  function render() {
    if (!analysis) return;
    pendingPlay = !!playing;
    if (playing) stop();
    renderId++;
    status('กำลังสร้างเสียงคอรัส…');
    worker.postMessage({
      type: 'render', id: renderId, tonic: +$('selTonic').value, mode: $('selMode').value,
      voices: selectedVoices(), style, removeMusic: $('optMusic').checked, natural: $('optNatural').checked,
    });
  }
  $('selTonic').addEventListener('change', render);
  $('selMode').addEventListener('change', render);
  $('optMusic').addEventListener('change', render);
  $('optNatural').addEventListener('change', render);
  $('styleSeg').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    style = b.dataset.style;
    $('styleSeg').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    render();
  }));

  // ---------- audio graph ----------
  function makeImpulse(c) {
    const fs = c.sampleRate, len = Math.floor(fs * 2.2), ir = c.createBuffer(2, len, fs);
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch);
      let seed = 1234 + ch * 777;
      for (let i = 0; i < len; i++) {
        seed = (seed * 16807) % 2147483647;
        const t = i / fs;
        d[i] = (seed / 2147483647 * 2 - 1) * Math.exp(-t * 3.2) * (t < 0.01 ? t / 0.01 : 1);
      }
    }
    return ir;
  }
  const gLead = () => +$('volLead').value, gHarm = () => +$('volHarm').value, gVerb = () => +$('volVerb').value;
  /** Build lead + harmony graph on any (Offline)AudioContext. */
  function buildGraph(c, withLead, offset) {
    const gL = c.createGain(), gH = c.createGain(), wet = c.createGain(), conv = c.createConvolver();
    gL.gain.value = withLead ? gLead() : 0; gH.gain.value = gHarm(); wet.gain.value = gVerb() * 0.9;
    conv.buffer = c === ctx ? (impulse || (impulse = makeImpulse(c))) : makeImpulse(c);
    gL.connect(c.destination); gH.connect(c.destination); gH.connect(conv); conv.connect(wet); wet.connect(c.destination);
    const sources = [];
    const mk = (buf, g) => { const s = c.createBufferSource(); s.buffer = buf; s.connect(g); sources.push(s); };
    mk(lead, gL);
    harm.forEach((h) => mk(h.buffer, gH));
    return { gL, gH, wet, sources };
  }

  function play(offset) {
    if (!lead || !harm.length) return;
    const c = audioCtx(); setSession('playback');
    stop(true);
    nodes = buildGraph(c, true);
    const startAt = c.currentTime + 0.05;
    nodes.sources.forEach((s) => s.start(startAt, offset));
    const srcs = nodes.sources;
    srcs[0].onended = () => {
      if (playing && playing.sources === srcs) {
        playing = null;
        if ($('chkLoop').checked) play(0); else { $('btnPlay').textContent = '▶'; cursor = 0; drawRoll(); }
      }
    };
    playing = { sources: srcs, startAt, offset };
    $('btnPlay').textContent = '❚❚';
    tick();
  }
  function stop(silent) {
    if (playing) {
      const p = playing; playing = null;
      p.sources.forEach((s) => { try { s.onended = null; s.stop(); } catch (e) { /* */ } });
      cursor = Math.min(lead ? lead.duration : 0, p.offset + Math.max(0, ctx.currentTime - p.startAt));
    }
    if (!silent) $('btnPlay').textContent = '▶';
  }
  const now = () => (playing ? playing.offset + Math.max(0, ctx.currentTime - playing.startAt) : cursor);
  function tick() { if (!playing) return; $('tCur').textContent = fmt(now()); drawRoll(true); requestAnimationFrame(tick); }
  $('btnPlay').addEventListener('click', () => {
    if (playing) { stop(); return; }
    play(cursor >= lead.duration - 0.05 ? 0 : cursor);
  });
  function applyGains() { if (nodes) { nodes.gL.gain.value = gLead(); nodes.gH.gain.value = gHarm(); nodes.wet.gain.value = gVerb() * 0.9; } markPreset(); }
  ['volLead', 'volHarm', 'volVerb'].forEach((id) => $(id).addEventListener('input', applyGains));
  $('presets').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    const p = b.dataset.preset;
    $('volLead').value = p === 'harm' ? 0 : 1;
    $('volHarm').value = p === 'lead' ? 0 : 1;
    applyGains();
    if (!playing) play(cursor >= lead.duration - 0.05 ? 0 : cursor);
  }));
  function markPreset() {
    const l = gLead(), h = gHarm();
    const p = l > 0 && h > 0 ? 'both' : l === 0 && h > 0 ? 'harm' : h === 0 && l > 0 ? 'lead' : '';
    $('presets').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.preset === p));
  }

  // ---------- piano roll ----------
  const PX = 80, H = 170;
  function drawRoll(fromTick) {
    if (!analysis || !lead) return;
    const cv = $('roll'), wrap = $('rollWrap'), dpr = window.devicePixelRatio || 1;
    const W = Math.max(wrap.clientWidth, Math.ceil(lead.duration * PX) + 30);
    if (cv.width !== Math.round(W * dpr)) {
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      cv.style.width = W + 'px'; cv.style.height = H + 'px';
    }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    let lo = Infinity, hi = -Infinity;
    const add = (n) => { if (n.end - n.start >= 4) { lo = Math.min(lo, n.midi); hi = Math.max(hi, n.midi); } };
    analysis.notes.forEach(add); harm.forEach((h) => h.notes.forEach(add));
    if (!isFinite(lo)) { lo = 55; hi = 72; }
    lo -= 1; hi += 1;
    const rowH = (H - 8) / (hi - lo + 1), y = (m) => 4 + (hi - m) * rowH, fl = flats(), hop = analysis.hop;
    const tx = (f) => 14 + f * hop * PX;
    for (let m = Math.ceil(lo); m <= hi; m++) {
      const black = [1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12);
      g.fillStyle = black ? 'rgba(255,255,255,0.02)' : 'rgba(255,255,255,0.045)';
      g.fillRect(0, y(m), W, rowH - 0.5);
    }
    g.strokeStyle = 'rgba(255,255,255,0.06)';
    for (let s = 0; s <= lead.duration; s++) { g.beginPath(); g.moveTo(14 + s * PX, 0); g.lineTo(14 + s * PX, H); g.stroke(); }
    const fontPx = Math.max(8, Math.min(11, rowH - 2));
    const bars = (notes, color) => {
      notes.forEach((n) => {
        if (n.end - n.start < 4) return;
        const x0 = tx(n.start), x1 = tx(n.end);
        g.fillStyle = color; rr(g, x0, y(n.midi) + 0.5, Math.max(2, x1 - x0 - 1), Math.max(2, rowH - 1.5), 3); g.fill();
        if (x1 - x0 > 22 && rowH >= 7) {
          g.fillStyle = '#0f1020'; g.font = `600 ${fontPx}px system-ui`;
          g.fillText(DSP.noteName(n.midi, fl).replace(/-?\d+$/, ''), x0 + 3, y(n.midi) + rowH / 2 + fontPx / 2 - 1.5);
        }
      });
    };
    harm.forEach((h) => bars(h.notes, css(VOICE_COLORS[h.voice])));
    bars(analysis.notes, css('--lead'));
    g.strokeStyle = 'rgba(255,255,255,.5)'; g.lineWidth = 1; g.beginPath();
    let pen = false;
    analysis.pitch.forEach((p, i) => {
      if (isNaN(p)) { pen = false; return; }
      const X = tx(i), Y = y(p) + rowH / 2;
      if (pen) g.lineTo(X, Y); else g.moveTo(X, Y); pen = true;
    });
    g.stroke();
    const px = 14 + now() * PX;
    g.strokeStyle = '#fff'; g.lineWidth = 2; g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
    if (fromTick && playing) {
      const sl = wrap.scrollLeft, vw = wrap.clientWidth;
      if (px > sl + vw * 0.8 || px < sl) wrap.scrollLeft = px - vw * 0.2;
    }
  }
  function rr(g, x, y, w, h, r) {
    r = Math.min(r, h / 2, w / 2);
    g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }
  $('roll').addEventListener('click', (e) => {
    if (!lead) return;
    const r = $('roll').getBoundingClientRect();
    const t = Math.min(lead.duration, Math.max(0, (e.clientX - r.left - 14) / PX));
    if (playing) play(t); else { cursor = t; $('tCur').textContent = fmt(t); drawRoll(); }
  });
  window.addEventListener('resize', () => drawRoll());

  function drawNoteList() {
    const fl = flats();
    const seq = (notes) => {
      const out = [];
      notes.forEach((n) => {
        if (n.end - n.start < 8) return;
        const name = DSP.noteName(n.midi, fl);
        if (out[out.length - 1] !== name) out.push(name);
      });
      return out;
    };
    const row = (t, color, notes) => `<div class="nl-row"><b style="color:${color}">${t}</b><div class="nl-notes">${seq(notes).slice(0, 120).map((s) => `<span>${s}</span>`).join('')}</div></div>`;
    $('noteList').innerHTML = row('หลัก', css('--lead'), analysis.notes) +
      harm.map((h) => row(DSP.VOICES[h.voice].label, css(VOICE_COLORS[h.voice]), h.notes)).join('');
  }

  // ---------- downloads (rendered with the same mix + reverb) ----------
  async function exportWav(withLead, name) {
    if (!harm.length) return;
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const fs = lead.sampleRate, len = lead.length + Math.floor(fs * 1.5);
    const oc = new OAC(2, len, fs);
    const gr = buildGraph(oc, withLead);
    gr.sources.forEach((s) => s.start(0));
    status('กำลังทำไฟล์…');
    const out = await new Promise((res, rej) => {
      oc.oncomplete = (e) => res(e.renderedBuffer);
      const p = oc.startRendering(); if (p && p.then) p.then(res, rej);
    });
    const L = out.getChannelData(0), R = out.getChannelData(1);
    let peak = 0;
    for (let i = 0; i < L.length; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
    if (peak > 0.98) { const k = 0.98 / peak; for (let i = 0; i < L.length; i++) { L[i] *= k; R[i] *= k; } }
    const blob = new Blob([DSP.encodeWav([L, R], fs)], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    status('โหลดไฟล์แล้ว', 'ok');
  }
  const keyStr = () => DSP.pcName(+$('selTonic').value, flats()) + ($('selMode').value === 'minor' ? 'm' : '');
  $('dlHarm').addEventListener('click', () => exportWav(false, `chorus-${keyStr()}.wav`));
  $('dlMix').addEventListener('click', () => exportWav(true, `mix-${keyStr()}.wav`));
})();
