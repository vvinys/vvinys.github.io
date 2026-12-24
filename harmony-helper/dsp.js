/* Harmony Helper — DSP core (pitch tracking, harmony mapping, TD-PSOLA pitch shift).
 * Works in a Web Worker (importScripts), in the browser, and in Node (require). */
(function (root) {
  'use strict';

  const NOTE_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const NOTE_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  const SCALES = {
    major: [0, 2, 4, 5, 7, 9, 11],
    minor: [0, 2, 3, 5, 7, 8, 10],
  };
  // Krumhansl–Kessler key profiles
  const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  // Harmony voices: diatonic steps + allowed semitone range (keeps chromatic notes sensible)
  const VOICES = {
    up3: { steps: 2, range: [3, 4], label: 'ขั้นคู่ 3 บน' },
    up5: { steps: 4, range: [6, 7], label: 'ขั้นคู่ 5 บน' },
    down3: { steps: -2, range: [-4, -3], label: 'ขั้นคู่ 3 ล่าง' },
    down6: { steps: -5, range: [-9, -8], label: 'ขั้นคู่ 6 ล่าง' },
    down8: { fixed: -12, label: 'คู่แปดล่าง' },
  };

  function usesFlats(tonic, mode) {
    const flatMajor = [5, 10, 3, 8, 1, 6]; // F Bb Eb Ab Db Gb
    const flatMinor = [2, 7, 0, 5, 10, 3]; // D G C F Bb Eb
    return mode === 'minor' ? flatMinor.includes(tonic) : flatMajor.includes(tonic);
  }

  function noteName(midi, flats) {
    const m = Math.round(midi);
    const names = flats ? NOTE_FLAT : NOTE_SHARP;
    return names[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
  }
  function pcName(pc, flats) {
    return (flats ? NOTE_FLAT : NOTE_SHARP)[((pc % 12) + 12) % 12];
  }

  const hzToMidi = (f) => 69 + 12 * Math.log2(f / 440);
  const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);

  // ---------- resampling ----------
  function lowpass(x, fs, fc) {
    // Two cascaded RBJ biquads (Butterworth-ish 4th order)
    const w0 = 2 * Math.PI * fc / fs, q = 0.7071;
    const alpha = Math.sin(w0) / (2 * q), c = Math.cos(w0);
    const a0 = 1 + alpha;
    const b0 = (1 - c) / 2 / a0, b1 = (1 - c) / a0, b2 = (1 - c) / 2 / a0;
    const a1 = -2 * c / a0, a2 = (1 - alpha) / a0;
    let y = Float32Array.from(x);
    for (let pass = 0; pass < 2; pass++) {
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let i = 0; i < y.length; i++) {
        const xi = y[i];
        const yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = xi; y2 = y1; y1 = yi;
        y[i] = yi;
      }
    }
    return y;
  }

  function resample(x, fsIn, fsOut) {
    if (fsIn === fsOut) return Float32Array.from(x);
    const src = fsOut < fsIn ? lowpass(x, fsIn, fsOut * 0.45) : x;
    const n = Math.floor(x.length * fsOut / fsIn);
    const y = new Float32Array(n);
    const r = fsIn / fsOut;
    for (let i = 0; i < n; i++) {
      const p = i * r, i0 = Math.floor(p), f = p - i0;
      const a = src[i0] || 0, b = src[i0 + 1] || 0;
      y[i] = a + (b - a) * f;
    }
    return y;
  }

  // ---------- pitch tracking (YIN) ----------
  /** Returns { midi: Float32Array (NaN = unvoiced), hop (sec) } */
  function trackPitch(x, fs, opts = {}) {
    const AFS = 16000;
    const hop = opts.hop || 0.01;
    const fmin = opts.fmin || 65, fmax = opts.fmax || 1000;
    const y = resample(x, fs, AFS);
    const W = 512;
    const tauMin = Math.floor(AFS / fmax), tauMax = Math.ceil(AFS / fmin);
    const span = W + tauMax;
    const nFrames = Math.max(0, Math.floor(y.length / (AFS * hop)));
    const midi = new Float32Array(nFrames).fill(NaN);
    const rms = new Float32Array(nFrames);
    const conf = new Float32Array(nFrames);
    const d = new Float32Array(tauMax + 1);
    let maxRms = 0;
    for (let f = 0; f < nFrames; f++) {
      const c = Math.round(f * AFS * hop);
      const s = Math.min(Math.max(0, c - (span >> 1)), Math.max(0, y.length - span));
      if (s + span > y.length) continue;
      let e = 0;
      for (let j = 0; j < W; j++) { const v = y[s + j]; e += v * v; }
      rms[f] = Math.sqrt(e / W);
      if (rms[f] > maxRms) maxRms = rms[f];
      // difference function
      d[0] = 0;
      for (let tau = 1; tau <= tauMax; tau++) {
        let sum = 0;
        for (let j = 0; j < W; j++) { const dv = y[s + j] - y[s + j + tau]; sum += dv * dv; }
        d[tau] = sum;
      }
      // cumulative mean normalized difference
      let running = 0;
      d[0] = 1;
      for (let tau = 1; tau <= tauMax; tau++) {
        running += d[tau];
        d[tau] = running > 0 ? d[tau] * tau / running : 1;
      }
      let best = -1;
      const thresh = 0.15;
      for (let tau = tauMin; tau <= tauMax; tau++) {
        if (d[tau] < thresh) {
          while (tau + 1 <= tauMax && d[tau + 1] < d[tau]) tau++;
          best = tau; break;
        }
      }
      if (best < 0) {
        let mv = Infinity;
        for (let tau = tauMin; tau <= tauMax; tau++) if (d[tau] < mv) { mv = d[tau]; best = tau; }
        if (mv > 0.3) { conf[f] = 1 - mv; continue; }
      }
      conf[f] = 1 - d[best];
      // parabolic interpolation
      let tb = best;
      if (best > tauMin && best < tauMax) {
        const a = d[best - 1], b = d[best], cc = d[best + 1];
        const den = a - 2 * b + cc;
        if (den !== 0) tb = best + 0.5 * (a - cc) / den;
      }
      midi[f] = hzToMidi(AFS / tb);
    }
    // energy gate
    const gate = Math.max(maxRms * 0.04, 1e-4);
    for (let f = 0; f < nFrames; f++) if (rms[f] < gate) midi[f] = NaN;
    return { midi, hop, rms, conf };
  }

  function median(arr) {
    const a = arr.slice().sort((p, q) => p - q);
    return a[a.length >> 1];
  }

  /** Smooth pitch track: median filter, fix octave jumps, drop blips, fill short gaps. */
  function cleanTrack(midiIn) {
    const n = midiIn.length;
    let m = Float32Array.from(midiIn);
    // fix isolated octave errors against local median
    for (let i = 0; i < n; i++) {
      if (isNaN(m[i])) continue;
      const nb = [];
      for (let k = i - 5; k <= i + 5; k++) if (k >= 0 && k < n && k !== i && !isNaN(midiIn[k])) nb.push(midiIn[k]);
      if (nb.length < 4) continue;
      const md = median(nb);
      const diff = m[i] - md;
      if (Math.abs(diff - 12) < 1.5) m[i] -= 12;
      else if (Math.abs(diff + 12) < 1.5) m[i] += 12;
      else if (Math.abs(diff - 19) < 1.5) m[i] -= 19; // 3rd harmonic
    }
    // median filter (5) within voiced frames
    const out = new Float32Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (isNaN(m[i])) continue;
      const w = [];
      for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < n && !isNaN(m[k])) w.push(m[k]);
      out[i] = median(w);
    }
    // fill short gaps (<= 4 frames) between close pitches
    for (let i = 1; i < n; i++) {
      if (!isNaN(out[i]) || isNaN(out[i - 1])) continue;
      let j = i;
      while (j < n && isNaN(out[j])) j++;
      if (j < n && j - i <= 4 && Math.abs(out[j] - out[i - 1]) < 2.5) {
        for (let k = i; k < j; k++) out[k] = out[i - 1] + (out[j] - out[i - 1]) * (k - i + 1) / (j - i + 1);
      }
      i = j;
    }
    // drop voiced runs shorter than 6 frames (60 ms)
    for (let i = 0; i < n; i++) {
      if (isNaN(out[i])) continue;
      let j = i;
      while (j < n && !isNaN(out[j])) j++;
      if (j - i < 6) for (let k = i; k < j; k++) out[k] = NaN;
      i = j;
    }
    return out;
  }

  /** Quantize to notes with hysteresis. Returns { noteFrames: Int16Array (-1 = none), notes: [{start,end,midi}] } */
  function segmentNotes(midi) {
    const n = midi.length;
    const nf = new Int16Array(n).fill(-1);
    const HOLD = 4;
    let i = 0;
    while (i < n) {
      if (isNaN(midi[i])) { i++; continue; }
      let j = i;
      while (j < n && !isNaN(midi[j])) j++;
      const head = [];
      for (let k = i; k < Math.min(j, i + 5); k++) head.push(midi[k]);
      let cur = Math.round(median(head));
      let cand = null, count = 0;
      for (let k = i; k < j; k++) {
        const r = Math.round(midi[k]);
        if (Math.abs(midi[k] - cur) > 0.6 && r !== cur) {
          if (r === cand) count++; else { cand = r; count = 1; }
          if (count >= HOLD) {
            cur = cand;
            for (let b = k - count + 1; b <= k; b++) nf[b] = cur;
            cand = null; count = 0;
            continue;
          }
        } else { cand = null; count = 0; }
        nf[k] = cur;
      }
      i = j;
    }
    const notes = [];
    for (let k = 0; k < n; k++) {
      if (nf[k] < 0) continue;
      if (notes.length && notes[notes.length - 1].end === k && notes[notes.length - 1].midi === nf[k]) notes[notes.length - 1].end = k + 1;
      else notes.push({ start: k, end: k + 1, midi: nf[k] });
    }
    return { noteFrames: nf, notes };
  }

  function pearson(a, b) {
    const n = a.length;
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
    return da && db ? num / Math.sqrt(da * db) : 0;
  }

  /** Estimate key from note durations. Returns ranked list [{tonic, mode, score}] */
  function detectKey(noteFrames) {
    const hist = new Array(12).fill(0);
    for (let i = 0; i < noteFrames.length; i++) if (noteFrames[i] >= 0) hist[noteFrames[i] % 12]++;
    const res = [];
    for (let t = 0; t < 12; t++) {
      const rot = hist.map((_, i) => hist[(i + t) % 12]);
      res.push({ tonic: t, mode: 'major', score: pearson(rot, KK_MAJOR) });
      res.push({ tonic: t, mode: 'minor', score: pearson(rot, KK_MINOR) });
    }
    res.sort((p, q) => q.score - p.score);
    return res;
  }

  /** Diatonic harmony note for a lead MIDI note in a given key. */
  function harmonyNote(lead, tonic, mode, voiceKey) {
    const v = VOICES[voiceKey];
    if (v.fixed !== undefined) return lead + v.fixed;
    const scale = SCALES[mode];
    const rel = lead - tonic;
    const oct = Math.floor(rel / 12);
    const pc = ((rel % 12) + 12) % 12;
    // nearest scale degree (prefer lower on a tie)
    let deg = 0, bestDist = 99;
    for (let i = 0; i < 7; i++) {
      const dist = Math.abs(scale[i] - pc);
      if (dist < bestDist) { bestDist = dist; deg = i; }
    }
    if (Math.abs(12 - pc) < bestDist) { deg = 0; }
    const baseOct = (Math.abs(12 - pc) < bestDist) ? oct + 1 : oct;
    let td = deg + v.steps;
    const tOct = baseOct + Math.floor(td / 7);
    td = ((td % 7) + 7) % 7;
    let target = tonic + tOct * 12 + scale[td];
    let iv = target - lead;
    if (iv < v.range[0]) target += v.range[0] - iv;
    if (iv > v.range[1]) target -= iv - v.range[1];
    return target;
  }

  /** Per-frame semitone shift for a voice. */
  function shiftCurve(noteFrames, tonic, mode, voiceKey) {
    const s = new Float32Array(noteFrames.length);
    for (let i = 0; i < noteFrames.length; i++) {
      s[i] = noteFrames[i] >= 0 ? harmonyNote(noteFrames[i], tonic, mode, voiceKey) - noteFrames[i] : 0;
    }
    return s;
  }

  // ---------- TD-PSOLA ----------
  /** Pitch marks over the whole signal. */
  function pitchMarks(x, fs, midi, hop) {
    const hopS = fs * hop;
    const n = x.length;
    const U = Math.round(fs * 0.005);
    const marks = []; // {pos, P, voiced, frame}
    const frameAt = (p) => Math.min(midi.length - 1, Math.max(0, Math.round(p / hopS)));
    const voicedAt = (p) => !isNaN(midi[frameAt(p)]);
    let lastP = Math.round(fs / 200);
    const periodAt = (p) => {
      const v = midi[frameAt(p)];
      if (!isNaN(v)) lastP = fs / midiToHz(v);
      return lastP;
    };
    let pos = 0;
    while (pos < n) {
      if (!voicedAt(pos)) {
        marks.push({ pos, P: U, voiced: false });
        pos += U;
        continue;
      }
      // voiced run: find its end
      let fEnd = frameAt(pos);
      while (fEnd < midi.length && !isNaN(midi[fEnd])) fEnd++;
      const runEnd = Math.min(n - 1, Math.round(fEnd * hopS));
      let P = periodAt(pos);
      // polarity and first mark
      let iMax = pos, iMin = pos;
      const lim = Math.min(n - 1, pos + Math.round(P));
      for (let i = pos; i <= lim; i++) { if (x[i] > x[iMax]) iMax = i; if (x[i] < x[iMin]) iMin = i; }
      const sign = Math.abs(x[iMax]) >= Math.abs(x[iMin]) ? 1 : -1;
      let m = sign > 0 ? iMax : iMin;
      marks.push({ pos: m, P, voiced: true });
      while (true) {
        P = periodAt(m);
        const cand = m + P;
        if (cand >= runEnd) break;
        const w = Math.max(1, Math.round(P * 0.25));
        let bi = Math.round(cand), bv = -Infinity;
        for (let i = Math.max(m + Math.round(P * 0.5), Math.round(cand) - w); i <= Math.min(n - 1, Math.round(cand) + w); i++) {
          const v = sign * x[i];
          if (v > bv) { bv = v; bi = i; }
        }
        m = bi;
        marks.push({ pos: m, P: periodAt(m), voiced: true });
      }
      pos = Math.max(pos + 1, Math.round(m + periodAt(m)));
    }
    return marks;
  }

  /** Pitch-shift x following a per-frame semitone curve. Time length preserved. */
  function psola(x, fs, marks, shift, hop, opts = {}) {
    const n = x.length;
    const hopS = fs * hop;
    const unvoicedGain = opts.unvoicedGain === undefined ? 0.6 : opts.unvoicedGain;
    const y = new Float32Array(n);
    const wsum = new Float32Array(n);
    if (!marks.length) return y;
    let k = 0;
    let t = marks[0].pos;
    while (t < n) {
      while (k + 1 < marks.length && Math.abs(marks[k + 1].pos - t) <= Math.abs(marks[k].pos - t)) k++;
      const mk = marks[k];
      const L = Math.max(2, Math.round(mk.P));
      let ratio = 1, gain = 1;
      if (mk.voiced) {
        const fi = Math.min(shift.length - 1, Math.max(0, Math.round(mk.pos / hopS)));
        ratio = Math.pow(2, shift[fi] / 12);
      } else gain = unvoicedGain;
      const ti = Math.round(t);
      for (let i = -L; i <= L; i++) {
        const si = mk.pos + i, oi = ti + i;
        if (si < 0 || si >= n || oi < 0 || oi >= n) continue;
        const w = 0.5 * (1 + Math.cos(Math.PI * i / L));
        y[oi] += x[si] * w * gain;
        wsum[oi] += w;
      }
      t += mk.voiced ? mk.P / ratio : mk.P;
    }
    for (let i = 0; i < n; i++) if (wsum[i] > 1) y[i] /= wsum[i];
    return y;
  }

  function encodeWav(channels, fs) {
    const nCh = channels.length, len = channels[0].length;
    const buf = new ArrayBuffer(44 + len * nCh * 2);
    const v = new DataView(buf);
    const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    ws(0, 'RIFF'); v.setUint32(4, 36 + len * nCh * 2, true); ws(8, 'WAVE');
    ws(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nCh, true);
    v.setUint32(24, fs, true); v.setUint32(28, fs * nCh * 2, true); v.setUint16(32, nCh * 2, true); v.setUint16(34, 16, true);
    ws(36, 'data'); v.setUint32(40, len * nCh * 2, true);
    let o = 44;
    for (let i = 0; i < len; i++) for (let c = 0; c < nCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2;
    }
    return buf;
  }

  const DSP = {
    NOTE_SHARP, NOTE_FLAT, SCALES, VOICES, usesFlats, noteName, pcName, hzToMidi, midiToHz,
    resample, trackPitch, cleanTrack, segmentNotes, detectKey, harmonyNote, shiftCurve,
    pitchMarks, psola, encodeWav,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = DSP;
  else root.DSP = DSP;
})(typeof self !== 'undefined' ? self : this);
