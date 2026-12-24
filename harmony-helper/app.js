/* Harmony Helper — UI */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const MAX_SEC = 180;
  const VOICE_COLORS = { up3: '--h1', up5: '--h2', down3: '--h3', down6: '--h4', down8: '--h5' };
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

  let ctx = null;
  let lead = null;          // AudioBuffer of lead vocal
  let analysis = null;      // from worker
  let harm = [];            // [{voice, buffer, notes}]
  let playing = null;       // {sources, startAt, offset}
  let renderId = 0;
  const worker = new Worker('worker.js');

  // ---------- helpers ----------
  function audioCtx() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  function setSession(type) {
    try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (e) { /* ignore */ }
  }
  const fmt = (s) => { s = Math.max(0, s); return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0'); };
  function status(el, text, cls) { el.textContent = text; el.className = 'status' + (cls ? ' ' + cls : ''); }
  function enable(id, on) { $(id).classList.toggle('disabled', !on); }
  function flats() { return DSP.usesFlats(+$('selTonic').value, $('selMode').value); }

  // ---------- settings UI ----------
  DSP.NOTE_SHARP.forEach((n, i) => {
    const o = document.createElement('option');
    o.value = i;
    o.textContent = n === DSP.NOTE_FLAT[i] ? n : n + ' / ' + DSP.NOTE_FLAT[i];
    $('selTonic').appendChild(o);
  });
  const VOICE_HINT = { up3: 'นิยมที่สุด', up5: 'ใส สูง', down3: 'นุ่ม ต่ำ', down6: 'ต่ำ อุ่น', down8: 'หนา ทุ้ม' };
  Object.entries(DSP.VOICES).forEach(([k, v]) => {
    const lab = document.createElement('label');
    lab.className = 'voice';
    lab.innerHTML = `<input type="checkbox" value="${k}" ${k === 'up3' ? 'checked' : ''}>
      <span class="sw" style="background:var(${VOICE_COLORS[k]})"></span>
      <span>${v.label}<small>${VOICE_HINT[k]}</small></span>`;
    $('voices').appendChild(lab);
  });
  const selectedVoices = () => [...$('voices').querySelectorAll('input:checked')].map((i) => i.value);

  // ---------- recording ----------
  let rec = null;
  $('btnRecord').addEventListener('click', async () => {
    if (rec) { rec.stop(); return; }
    stop();
    audioCtx();
    setSession('play-and-record');
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } catch (e) {
      status($('inputStatus'), 'เปิดไมค์ไม่ได้: ' + (e.message || e.name) + ' (ลองอนุญาตไมค์ในเบราว์เซอร์)', 'err');
      return;
    }
    const types = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
    const mimeType = window.MediaRecorder && types.find((t) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t));
    let mr;
    try { mr = new MediaRecorder(stream, mimeType ? { mimeType } : undefined); }
    catch (e) { status($('inputStatus'), 'เบราว์เซอร์นี้อัดเสียงไม่ได้ ลองเลือกไฟล์แทน', 'err'); stream.getTracks().forEach((t) => t.stop()); return; }
    const chunks = [];
    const t0 = Date.now();
    const timer = setInterval(() => {
      const s = (Date.now() - t0) / 1000;
      $('recTime').textContent = fmt(s);
      if (s >= MAX_SEC) mr.stop();
    }, 200);
    mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    mr.onstop = async () => {
      clearInterval(timer);
      stream.getTracks().forEach((t) => t.stop());
      rec = null;
      $('btnRecord').classList.remove('on');
      $('recLabel').textContent = 'แตะเพื่ออัดใหม่';
      setSession('playback');
      const blob = new Blob(chunks, { type: mr.mimeType || mimeType || 'audio/mp4' });
      await loadArrayBuffer(await blob.arrayBuffer(), 'เสียงที่อัด');
    };
    mr.start(250);
    rec = mr;
    $('btnRecord').classList.add('on');
    $('recLabel').textContent = 'กำลังอัด… แตะเพื่อหยุด';
    status($('inputStatus'), '');
  });

  $('fileInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    stop();
    audioCtx();
    await loadArrayBuffer(await f.arrayBuffer(), f.name);
    e.target.value = '';
  });

  function decode(ab) {
    const c = audioCtx();
    return new Promise((res, rej) => {
      const p = c.decodeAudioData(ab, res, rej);
      if (p && p.then) p.then(res, rej);
    });
  }

  async function loadArrayBuffer(ab, name) {
    status($('inputStatus'), 'กำลังเปิดไฟล์…');
    let buf;
    try { buf = await decode(ab); }
    catch (e) { status($('inputStatus'), 'เปิดไฟล์เสียงนี้ไม่ได้ ลองไฟล์ .m4a .mp3 หรือ .wav', 'err'); return; }
    const fs = buf.sampleRate;
    const len = Math.min(buf.length, Math.floor(MAX_SEC * fs));
    const mono = new Float32Array(len);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < len; i++) mono[i] += d[i] / buf.numberOfChannels;
    }
    // normalize lead to a comfortable level
    let peak = 0;
    for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(mono[i]));
    if (peak > 0) { const g = 0.9 / peak; for (let i = 0; i < len; i++) mono[i] *= g; }
    lead = ctx.createBuffer(1, len, fs);
    lead.getChannelData(0).set(mono);
    harm = []; analysis = null; renderId++;
    enable('step-play', false);
    enable('step-settings', false);
    const cut = buf.length > len ? ' (ใช้แค่ 3 นาทีแรก)' : '';
    status($('inputStatus'), `${name} · ${fmt(len / fs)}${cut} · กำลังฟังโน้ต…`);
    worker.postMessage({ type: 'analyze', samples: mono.slice(), sampleRate: fs });
  }

  // ---------- worker ----------
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'progress') {
      status(analysis ? $('renderStatus') : $('inputStatus'), m.text);
    } else if (m.type === 'error') {
      status(analysis ? $('renderStatus') : $('inputStatus'), 'มีปัญหา: ' + m.text, 'err');
    } else if (m.type === 'analyzed') {
      analysis = m;
      if (m.voicedFrames < 20) {
        status($('inputStatus'), 'ไม่เจอเสียงร้องที่ชัดพอ ลองอัดใกล้ไมค์ขึ้นหรือร้องดังขึ้นอีกนิด', 'err');
        return;
      }
      status($('inputStatus'), `พร้อมแล้ว · เจอ ${m.notes.filter((n) => n.end - n.start >= 8).length} โน้ต`, 'ok');
      const best = m.keys[0];
      $('selTonic').value = best.tonic;
      $('selMode').value = best.mode;
      showKeyGuess();
      enable('step-settings', true);
      render();
    } else if (m.type === 'rendered') {
      if (m.id !== renderId) return;
      harm = m.out.map((o) => {
        const b = ctx.createBuffer(1, o.samples.length, lead.sampleRate);
        b.getChannelData(0).set(o.samples);
        return { voice: o.voice, buffer: b, notes: o.notes };
      });
      status($('renderStatus'), 'เสร็จแล้ว ลองกดเล่นด้านล่างได้เลย', 'ok');
      enable('step-play', true);
      drawRoll();
      drawNoteList();
      $('tDur').textContent = fmt(lead.duration);
    }
  };

  function keyLabel(k) {
    const f = DSP.usesFlats(k.tonic, k.mode);
    return DSP.pcName(k.tonic, f) + ' ' + (k.mode === 'major' ? 'major' : 'minor');
  }
  function showKeyGuess() {
    if (!analysis) return;
    const el = $('keyGuess');
    const [a, ...rest] = analysis.keys;
    el.innerHTML = `🎯 เดาว่าเพลงอยู่คีย์ <b>${keyLabel(a)}</b> · ถ้าไม่ใช่ เลือกเองได้ หรือลอง `;
    rest.forEach((k) => {
      const b = document.createElement('button');
      b.textContent = keyLabel(k);
      b.onclick = () => { $('selTonic').value = k.tonic; $('selMode').value = k.mode; render(); };
      el.appendChild(b);
    });
  }

  function render() {
    if (!analysis) return;
    const voices = selectedVoices();
    if (!voices.length) { status($('renderStatus'), 'เลือกเสียงคอรัสอย่างน้อย 1 แบบ', 'err'); return; }
    stop();
    renderId++;
    status($('renderStatus'), 'กำลังสร้างเสียงคอรัส…');
    worker.postMessage({ type: 'render', id: renderId, tonic: +$('selTonic').value, mode: $('selMode').value, voices });
  }
  $('btnRender').addEventListener('click', () => { audioCtx(); render(); });
  $('selTonic').addEventListener('change', render);
  $('selMode').addEventListener('change', render);
  $('voices').addEventListener('change', render);

  // ---------- playback ----------
  const leadGain = () => +$('volLead').value;
  const harmGain = () => +$('volHarm').value;
  let gains = null;

  function play(offset) {
    if (!lead) return;
    const c = audioCtx();
    setSession('playback');
    stop(true);
    const gL = c.createGain(); gL.gain.value = leadGain();
    const gH = c.createGain(); gH.gain.value = harmGain();
    gL.connect(c.destination); gH.connect(c.destination);
    const sources = [];
    const mk = (buf, g) => { const s = c.createBufferSource(); s.buffer = buf; s.connect(g); sources.push(s); return s; };
    mk(lead, gL);
    harm.forEach((h) => mk(h.buffer, gH));
    const startAt = c.currentTime + 0.05;
    sources.forEach((s) => s.start(startAt, offset));
    sources[0].onended = () => {
      if (playing && playing.sources === sources) {
        const loop = $('chkLoop').checked;
        playing = null;
        if (loop) play(0); else { $('btnPlay').textContent = '▶'; cursor = 0; drawRoll(); }
      }
    };
    gains = { gL, gH };
    playing = { sources, startAt, offset };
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
  let cursor = 0;
  function now() { return playing ? playing.offset + Math.max(0, ctx.currentTime - playing.startAt) : cursor; }
  function tick() {
    if (!playing) return;
    $('tCur').textContent = fmt(now());
    drawRoll(true);
    requestAnimationFrame(tick);
  }
  $('btnPlay').addEventListener('click', () => {
    if (playing) { stop(); return; }
    play(cursor >= (lead ? lead.duration - 0.05 : 0) ? 0 : cursor);
  });
  $('volLead').addEventListener('input', () => { if (gains) gains.gL.gain.value = leadGain(); markPreset(); });
  $('volHarm').addEventListener('input', () => { if (gains) gains.gH.gain.value = harmGain(); markPreset(); });
  document.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => {
    const p = b.dataset.preset;
    $('volLead').value = p === 'harm' ? 0 : 1;
    $('volHarm').value = p === 'lead' ? 0 : 1;
    if (gains) { gains.gL.gain.value = leadGain(); gains.gH.gain.value = harmGain(); }
    markPreset();
    if (!playing) play(cursor >= lead.duration - 0.05 ? 0 : cursor);
  }));
  function markPreset() {
    const l = leadGain(), h = harmGain();
    const p = l > 0 && h > 0 ? 'both' : l === 0 && h > 0 ? 'harm' : h === 0 && l > 0 ? 'lead' : '';
    document.querySelectorAll('[data-preset]').forEach((b) => b.classList.toggle('active', b.dataset.preset === p));
  }

  // ---------- piano roll ----------
  const PX_PER_SEC = 90;
  function rollRange() {
    let lo = Infinity, hi = -Infinity;
    const add = (n) => { lo = Math.min(lo, n.midi); hi = Math.max(hi, n.midi); };
    analysis.notes.forEach(add);
    harm.forEach((h) => h.notes.forEach(add));
    if (!isFinite(lo)) { lo = 55; hi = 72; }
    return { lo: lo - 2, hi: hi + 2 };
  }
  function drawRoll(fromTick) {
    if (!analysis || !lead) return;
    const cv = $('roll'), wrap = $('rollWrap');
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(wrap.clientWidth, Math.ceil(lead.duration * PX_PER_SEC) + 40);
    const H = 240;
    if (cv.width !== Math.round(W * dpr)) {
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      cv.style.width = W + 'px'; cv.style.height = H + 'px';
    }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const { lo, hi } = rollRange();
    const rowH = (H - 20) / (hi - lo + 1);
    const y = (m) => 10 + (hi - m) * rowH;
    const fl = flats();
    const hop = analysis.hop;
    const tx = (frame) => 20 + frame * hop * PX_PER_SEC;
    // rows
    for (let m = Math.ceil(lo); m <= hi; m++) {
      const black = [1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12);
      g.fillStyle = black ? 'rgba(255,255,255,0.025)' : 'rgba(255,255,255,0.05)';
      g.fillRect(0, y(m), W, rowH - 1);
      if (m % 12 === 0) { g.fillStyle = 'rgba(255,255,255,.35)'; g.font = '10px system-ui'; g.fillText(DSP.noteName(m, fl), 2, y(m) + rowH - 3); }
    }
    // seconds grid
    g.strokeStyle = 'rgba(255,255,255,0.06)';
    for (let s = 0; s <= lead.duration; s++) { g.beginPath(); g.moveTo(20 + s * PX_PER_SEC, 0); g.lineTo(20 + s * PX_PER_SEC, H); g.stroke(); }
    const bars = (notes, color, label) => {
      g.fillStyle = color;
      notes.forEach((n) => {
        if (n.end - n.start < 4) return;
        const x0 = tx(n.start), x1 = tx(n.end);
        roundRect(g, x0, y(n.midi) + 1, Math.max(2, x1 - x0 - 1), rowH - 3, 3);
        g.fill();
        if (label && x1 - x0 > 26) {
          g.save(); g.fillStyle = '#0f1020'; g.font = `600 ${Math.min(11, rowH - 3)}px system-ui`;
          g.fillText(DSP.noteName(n.midi, fl).replace(/-?\d+$/, ''), x0 + 3, y(n.midi) + rowH - 4);
          g.restore(); g.fillStyle = color;
        }
      });
    };
    harm.forEach((h) => bars(h.notes, css(VOICE_COLORS[h.voice]), true));
    bars(analysis.notes, css('--lead'), true);
    // continuous pitch line
    g.strokeStyle = 'rgba(255,255,255,.55)'; g.lineWidth = 1.2; g.beginPath();
    let pen = false;
    analysis.pitch.forEach((p, i) => {
      if (isNaN(p)) { pen = false; return; }
      const X = tx(i), Y = y(p) + rowH / 2 - 1;
      if (pen) g.lineTo(X, Y); else g.moveTo(X, Y);
      pen = true;
    });
    g.stroke();
    // playhead
    const px = 20 + now() * PX_PER_SEC;
    g.strokeStyle = '#fff'; g.lineWidth = 2; g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
    if (fromTick && playing) {
      const sl = wrap.scrollLeft, vw = wrap.clientWidth;
      if (px > sl + vw * 0.8 || px < sl) wrap.scrollLeft = px - vw * 0.2;
    }
    // legend
    $('legend').innerHTML = `<span><i style="background:${css('--lead')}"></i>เสียงหลัก</span>` +
      harm.map((h) => `<span><i style="background:${css(VOICE_COLORS[h.voice])}"></i>${DSP.VOICES[h.voice].label}</span>`).join('');
  }
  function roundRect(g, x, y, w, h, r) {
    g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }
  $('roll').addEventListener('click', (e) => {
    if (!lead) return;
    const r = $('roll').getBoundingClientRect();
    const t = Math.min(lead.duration, Math.max(0, (e.clientX - r.left - 20) / PX_PER_SEC));
    if (playing) play(t); else { cursor = t; $('tCur').textContent = fmt(t); drawRoll(); }
  });
  window.addEventListener('resize', () => drawRoll());

  // ---------- note list ----------
  function drawNoteList() {
    const fl = flats();
    const seq = (notes) => {
      const out = [];
      notes.forEach((n) => {
        if (n.end - n.start < 8) return; // skip < 80ms blips
        const name = DSP.noteName(n.midi, fl);
        if (out.length && out[out.length - 1] === name) return;
        out.push(name);
      });
      return out;
    };
    const row = (title, color, notes) => `<div class="nl-row"><b style="color:${color}">${title}</b><div class="nl-notes">${seq(notes).slice(0, 80).map((s) => `<span>${s}</span>`).join('')}</div></div>`;
    $('noteList').innerHTML = row('เสียงหลัก', css('--lead'), analysis.notes) +
      harm.map((h) => row(DSP.VOICES[h.voice].label, css(VOICE_COLORS[h.voice]), h.notes)).join('');
  }

  // ---------- downloads ----------
  function download(samples, name) {
    let peak = 0;
    for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
    if (peak > 0.99) { const g = 0.99 / peak; for (let i = 0; i < samples.length; i++) samples[i] *= g; }
    const blob = new Blob([DSP.encodeWav([samples], lead.sampleRate)], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  function key() { return DSP.pcName(+$('selTonic').value, flats()) + ($('selMode').value === 'minor' ? 'm' : ''); }
  $('dlHarm').addEventListener('click', () => {
    if (!harm.length) return;
    const n = lead.length, s = new Float32Array(n);
    harm.forEach((h) => { const d = h.buffer.getChannelData(0); for (let i = 0; i < n; i++) s[i] += d[i]; });
    download(s, `chorus-${key()}.wav`);
  });
  $('dlMix').addEventListener('click', () => {
    const n = lead.length, s = new Float32Array(n), gl = leadGain(), gh = harmGain();
    const ld = lead.getChannelData(0);
    for (let i = 0; i < n; i++) s[i] = ld[i] * gl;
    harm.forEach((h) => { const d = h.buffer.getChannelData(0); for (let i = 0; i < n; i++) s[i] += d[i] * gh; });
    download(s, `mix-${key()}.wav`);
  });
})();
