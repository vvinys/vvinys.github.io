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
  const worker = new Worker('worker.js?v=4');
  let sepWorker = null, vocalBuf = null, vocalOnly = false, full = null, sel = { a: 0, b: 0 }, srcKind = 'file', selPlay = null;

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
      await loadArrayBuffer(await blob.arrayBuffer(), 'เสียงที่อัด', false, 'mic');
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
    await loadArrayBuffer(ab, f.name, isVideo, isVideo ? 'video' : 'file');
  });

  function decode(ab) {
    const c = audioCtx();
    return new Promise((res, rej) => { const p = c.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); });
  }

  async function loadArrayBuffer(ab, name, isVideo, kind) {
    let buf;
    try { buf = await decode(ab); }
    catch (e) {
      status(isVideo
        ? 'ดึงเสียงจากคลิปนี้ไม่ได้ ลองคลิป .mp4 หรือ .mov จากกล้องมือถือ หรือแปลงเป็นไฟล์เสียงก่อน'
        : 'เปิดไฟล์เสียงนี้ไม่ได้ ลองไฟล์ .m4a .mp3 หรือ .wav', 'err');
      return;
    }
    const fs = buf.sampleRate, nCh = Math.min(2, buf.numberOfChannels);
    let peak = 0;
    for (let c = 0; c < nCh; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i])); }
    if (peak < 1e-4) { status('ไฟล์นี้ไม่มีเสียง', 'err'); return; }
    full = ctx.createBuffer(nCh, buf.length, fs);
    for (let c = 0; c < nCh; c++) { const d = buf.getChannelData(c), o = full.getChannelData(c), g = 0.9 / peak; for (let i = 0; i < d.length; i++) o[i] = d[i] * g; }
    srcKind = kind;
    stopSel();
    harm = []; analysis = null; renderId++; cursor = 0; lead = null; setVocal(null);
    enable('cardPlay', false); enable('cardSettings', false);
    $('rollEmpty').style.display = 'grid';
    const dur = full.duration;
    sel = { a: 0, b: dur <= 45 ? dur : 30 };
    $('optAI').checked = kind !== 'mic';
    $('waveBox').hidden = false;
    drawWave();
    if (kind === 'mic' && dur <= MAX_SEC) { sel.b = dur; drawWave(); start(); }
    else status(`${name} · ${fmt(dur)} · ลากบนคลื่นเสียงเพื่อเลือกท่อน แล้วกด "เริ่มทำคอรัสท่อนนี้"`);
  }

  // ---------- waveform + selection ----------
  let peaks = null;
  function drawWave() {
    if (!full) return;
    const cv = $('wave'), dpr = window.devicePixelRatio || 1, W = cv.clientWidth || 300, H = 64;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); peaks = null; }
    if (!peaks || peaks.length !== W) {
      peaks = new Float32Array(W);
      const d0 = full.getChannelData(0), d1 = full.numberOfChannels > 1 ? full.getChannelData(1) : d0, per = full.length / W;
      for (let x = 0; x < W; x++) {
        let m = 0; const a = Math.floor(x * per), b = Math.min(full.length, Math.floor((x + 1) * per));
        for (let i = a; i < b; i += 4) m = Math.max(m, Math.abs(d0[i]), Math.abs(d1[i]));
        peaks[x] = m;
      }
    }
    const g = cv.getContext('2d'), dur = full.duration;
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const xa = sel.a / dur * W, xb = sel.b / dur * W;
    g.fillStyle = 'rgba(124,140,255,.18)'; g.fillRect(xa, 0, xb - xa, H);
    for (let x = 0; x < W; x++) {
      const h = Math.max(1, peaks[x] * (H / 2 - 3));
      g.fillStyle = x >= xa && x <= xb ? '#9aa6ff' : 'rgba(255,255,255,.28)';
      g.fillRect(x, H / 2 - h, 1, 2 * h);
    }
    g.fillStyle = '#b8c0ff'; g.fillRect(xa - 1, 0, 2, H); g.fillRect(xb - 1, 0, 2, H);
    g.fillRect(xa - 4, H / 2 - 9, 8, 18); g.fillRect(xb - 4, H / 2 - 9, 8, 18);
    if (selPlay) {
      const t = selPlay.a + (ctx.currentTime - selPlay.t0);
      g.fillStyle = '#fff'; g.fillRect(t / dur * W - 1, 0, 2, H);
    }
    const len = sel.b - sel.a;
    $('selInfo').textContent = `${fmt(sel.a)}–${fmt(sel.b)} (${Math.round(len)} วิ)`;
    const aiTooLong = $('optAI').checked && len > 120;
    $('btnStart').disabled = len < 1 || len > MAX_SEC || aiTooLong;
    $('btnStart').textContent = aiTooLong ? 'แยกด้วย AI ได้ทีละไม่เกิน 2 นาที' : len > MAX_SEC ? 'เลือกไม่เกิน 3 นาที' : 'เริ่มทำคอรัสท่อนนี้';
  }
  (() => {
    const cv = $('wave');
    let mode = null, anchor = 0;
    const tAt = (e) => { const r = cv.getBoundingClientRect(); return Math.min(full.duration, Math.max(0, (e.clientX - r.left) / r.width * full.duration)); };
    cv.addEventListener('pointerdown', (e) => {
      if (!full) return;
      cv.setPointerCapture(e.pointerId);
      const t = tAt(e), r = cv.getBoundingClientRect(), px = (x) => x / full.duration * r.width;
      const dA = Math.abs(px(t) - px(sel.a)), dB = Math.abs(px(t) - px(sel.b));
      if (Math.min(dA, dB) < 16) mode = dA < dB ? 'a' : 'b';
      else { mode = 'new'; anchor = t; sel = { a: t, b: t }; }
      drawWave();
    });
    cv.addEventListener('pointermove', (e) => {
      if (!mode) return;
      const t = tAt(e);
      if (mode === 'a') sel.a = Math.min(t, sel.b - 0.2);
      else if (mode === 'b') sel.b = Math.max(t, sel.a + 0.2);
      else sel = { a: Math.min(anchor, t), b: Math.max(anchor, t) };
      drawWave();
    });
    const up = () => {
      if (mode === 'new' && sel.b - sel.a < 0.3) sel = { a: sel.a, b: Math.min(full.duration, sel.a + 20) };
      mode = null; drawWave();
    };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    window.addEventListener('resize', () => { peaks = null; drawWave(); });
  })();
  $('btnSelAll').addEventListener('click', () => { if (!full) return; sel = { a: 0, b: Math.min(full.duration, MAX_SEC) }; drawWave(); });
  $('optAI').addEventListener('change', drawWave);
  function stopSel() { if (selPlay) { try { selPlay.src.stop(); } catch (e) { /* */ } selPlay = null; $('btnSelPlay').textContent = '▶ ฟังท่อนนี้'; drawWave(); } }
  $('btnSelPlay').addEventListener('click', () => {
    if (selPlay) { stopSel(); return; }
    if (!full) return;
    stop();
    const c = audioCtx(), src = c.createBufferSource();
    src.buffer = full; src.connect(c.destination);
    const t0 = c.currentTime + 0.03;
    src.start(t0, sel.a, sel.b - sel.a);
    selPlay = { src, a: sel.a, t0 };
    src.onended = () => { if (selPlay && selPlay.src === src) stopSel(); };
    $('btnSelPlay').textContent = '■ หยุด';
    const loop = () => { if (selPlay && selPlay.src === src) { drawWave(); requestAnimationFrame(loop); } };
    loop();
  });
  $('btnStart').addEventListener('click', () => { audioCtx(); start(); });

  function sliceSel() {
    const fs = full.sampleRate, a = Math.floor(sel.a * fs), b = Math.min(full.length, Math.floor(sel.b * fs));
    const out = ctx.createBuffer(full.numberOfChannels, b - a, fs);
    for (let c = 0; c < full.numberOfChannels; c++) out.getChannelData(c).set(full.getChannelData(c).subarray(a, b));
    return out;
  }
  function start() {
    if (!full) return;
    stopSel(); stop();
    lead = sliceSel();
    harm = []; analysis = null; renderId++; cursor = 0; setVocal(null);
    enable('cardPlay', false); enable('cardSettings', false);
    $('rollEmpty').style.display = 'grid';
    $('btnStart').disabled = true;
    const chans = [];
    for (let c = 0; c < lead.numberOfChannels; c++) chans.push(lead.getChannelData(c).slice());
    if ($('optAI').checked) separate(chans, lead.sampleRate);
    else analyze(chans, lead.sampleRate, false);
  }
  function analyze(chans, fs, separated) {
    status('กำลังฟังโน้ต…');
    worker.postMessage({ type: 'analyze', channels: chans, sampleRate: fs, separated });
  }

  // ---------- AI vocal separation ----------
  let sepId = 0;
  function separate(chans, fs) {
    const myId = ++sepId;
    if (!sepWorker) {
      try { sepWorker = new Worker('sep-worker.js?v=1', { type: 'module' }); }
      catch (e) { fallback(chans, fs, 'เบราว์เซอร์นี้รัน AI ไม่ได้'); return; }
    }
    const SR = 44100;
    const L = DSP.resample(chans[0], fs, SR), R = chans[1] ? DSP.resample(chans[1], fs, SR) : L.slice();
    status('กำลังเตรียม AI แยกเสียงร้อง…');
    sepWorker.onmessage = (e) => {
      const m = e.data;
      if (myId !== sepId) return;
      if (m.type === 'progress') {
        if (m.phase === 'download') status(`กำลังโหลดโมเดล AI ${Math.round(m.got / 1e6)}/${Math.round(m.total / 1e6)} MB (ครั้งแรกครั้งเดียว)`);
        else if (m.phase === 'cached' || m.phase === 'init') status('กำลังเปิดโมเดล AI…');
        else if (m.phase === 'run') status(`AI กำลังแยกเสียงร้อง ${m.done}/${m.total}${m.backend === 'wasm' ? ' (เครื่องนี้ไม่มี WebGPU อาจช้าหน่อย)' : ''}`);
      } else if (m.type === 'separated') {
        let vl = m.left, vr = m.right;
        if (fs !== SR) { vl = DSP.resample(vl, SR, fs); vr = DSP.resample(vr, SR, fs); }
        const n = chans[0].length;
        const fit = (v) => { const o = new Float32Array(n); o.set(v.subarray(0, n)); return o; };
        vocal = [fit(vl), fit(vr)];
        const vb = ctx.createBuffer(2, n, fs);
        vb.getChannelData(0).set(vocal[0]); vb.getChannelData(1).set(vocal[1]);
        setVocal(vb);
        analyze([vocal[0].slice(), vocal[1].slice()], fs, true);
      } else if (m.type === 'error') {
        fallback(chans, fs, m.text);
      }
    };
    sepWorker.onerror = (e) => { if (myId === sepId) fallback(chans, fs, (e && e.message) || 'โหลด AI ไม่ได้'); };
    sepWorker.postMessage({ type: 'separate', id: myId, left: L, right: R }, [L.buffer, R.buffer]);
  }
  let vocal = null;
  function setVocal(buf) {
    vocalBuf = buf;
    $('presetVocal').hidden = !buf; $('dlVocal').hidden = !buf;
    if (!buf && vocalOnly) { vocalOnly = false; $('volLead').value = 1; $('volHarm').value = 1; markPreset(); }
  }
  function fallback(chans, fs, why) {
    sepId++;
    if (sepWorker) { sepWorker.terminate(); sepWorker = null; }
    status('ใช้ AI ไม่ได้ (' + why + ') เลยแยกเสียงแบบเบาแทน…', 'err');
    setTimeout(() => analyze(chans, fs, false), 50);
  }

  // ---------- worker ----------
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'progress') status(m.text);
    else if (m.type === 'error') { status('มีปัญหา: ' + m.text, 'err'); drawWave(); }
    else if (m.type === 'analyzed') {
      analysis = m;
      drawWave();
      if (m.voicedFrames < 20) { drawWave(); status('ไม่เจอเสียงร้องที่ชัดพอ ลองอัดใกล้ไมค์ขึ้น หรือร้องดังขึ้นอีกนิด', 'err'); return; }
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
      status(`พร้อมแล้ว · เจอ ${n} โน้ต${analysis.separated ? ' · แยกเสียงร้องด้วย AI' : analysis.music ? ' · มีดนตรีปน' : ''} · กด ▶ ฟังได้เลย`, 'ok');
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
    const gL = c.createGain(), gH = c.createGain(), gV = c.createGain(), wet = c.createGain(), conv = c.createConvolver();
    gL.gain.value = withLead && !vocalOnly ? gLead() : 0; gH.gain.value = vocalOnly ? 0 : gHarm(); gV.gain.value = vocalOnly ? 1 : 0;
    wet.gain.value = gVerb() * 0.9;
    conv.buffer = c === ctx ? (impulse || (impulse = makeImpulse(c))) : makeImpulse(c);
    // soften the harmony so it sits behind the lead: trim lows and a touch of the highs
    const hp = c.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 130;
    const sh = c.createBiquadFilter(); sh.type = 'highshelf'; sh.frequency.value = 5500; sh.gain.value = -4;
    gH.connect(hp); hp.connect(sh);
    gL.connect(c.destination); gV.connect(c.destination); sh.connect(c.destination); sh.connect(conv); conv.connect(wet); wet.connect(c.destination);
    const sources = [];
    const mk = (buf, g) => { const s = c.createBufferSource(); s.buffer = buf; s.connect(g); sources.push(s); };
    mk(lead, gL);
    harm.forEach((h) => mk(h.buffer, gH));
    if (vocalBuf) mk(vocalBuf, gV);
    return { gL, gH, gV, wet, sources };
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
  function applyGains() {
    if (nodes) {
      nodes.gL.gain.value = vocalOnly ? 0 : gLead(); nodes.gH.gain.value = vocalOnly ? 0 : gHarm();
      nodes.gV.gain.value = vocalOnly ? 1 : 0; nodes.wet.gain.value = gVerb() * 0.9;
    }
    markPreset();
  }
  ['volLead', 'volHarm', 'volVerb'].forEach((id) => $(id).addEventListener('input', () => { if (id !== 'volVerb') vocalOnly = false; applyGains(); }));
  $('presets').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    const p = b.dataset.preset;
    vocalOnly = p === 'vocal';
    if (!vocalOnly) { $('volLead').value = p === 'harm' ? 0 : 1; $('volHarm').value = p === 'lead' ? 0 : 1; }
    applyGains();
    if (!playing) play(cursor >= lead.duration - 0.05 ? 0 : cursor);
  }));
  function markPreset() {
    const l = gLead(), h = gHarm();
    const p = vocalOnly ? 'vocal' : l > 0 && h > 0 ? 'both' : l === 0 && h > 0 ? 'harm' : h === 0 && l > 0 ? 'lead' : '';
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
    const keepV = vocalOnly; vocalOnly = false;
    const gr = buildGraph(oc, withLead);
    vocalOnly = keepV;
    if (!withLead) gr.gL.gain.value = 0;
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
  $('dlVocal').addEventListener('click', () => {
    if (!vocalBuf) return;
    const blob = new Blob([DSP.encodeWav([vocalBuf.getChannelData(0), vocalBuf.getChannelData(1)], vocalBuf.sampleRate)], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = 'vocal-only.wav'; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  });
})();
