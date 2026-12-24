/* Harmony Helper — DSP core v2
 * - Pitch tracking: YIN candidates + Viterbi (pYIN-style) for stable tracking with accompaniment
 * - Stereo center-channel extraction (vocals are usually panned center)
 * - Harmonic-mask vocal isolation (keeps the voice's harmonics, drops instruments)
 * - Diatonic harmony mapping with glides between notes
 * - TD-PSOLA pitch shift (formant-preserving) + optional "oo" guide-tone synth
 * Works in a Web Worker (importScripts), in the browser, and in Node (require). */
(function (root) {
  'use strict';

  const NOTE_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const NOTE_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };
  const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  const VOICES = {
    up3: { steps: 2, range: [3, 4], label: '3 บน' },
    up5: { steps: 4, range: [6, 7], label: '5 บน' },
    down3: { steps: -2, range: [-4, -3], label: '3 ล่าง' },
    down6: { steps: -5, range: [-9, -8], label: '6 ล่าง' },
    down8: { fixed: -12, label: 'คู่ 8 ล่าง' },
  };

  function usesFlats(tonic, mode) {
    const flatMajor = [5, 10, 3, 8, 1, 6];
    const flatMinor = [2, 7, 0, 5, 10, 3];
    return mode === 'minor' ? flatMinor.includes(tonic) : flatMajor.includes(tonic);
  }
  function noteName(midi, flats) {
    const m = Math.round(midi);
    return (flats ? NOTE_FLAT : NOTE_SHARP)[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
  }
  function pcName(pc, flats) { return (flats ? NOTE_FLAT : NOTE_SHARP)[((pc % 12) + 12) % 12]; }
  const hzToMidi = (f) => 69 + 12 * Math.log2(f / 440);
  const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);

  // ---------- filters / resampling ----------
  function biquad(x, fs, fc, type, passes) {
    const w0 = 2 * Math.PI * fc / fs, q = 0.7071;
    const alpha = Math.sin(w0) / (2 * q), c = Math.cos(w0), a0 = 1 + alpha;
    let b0, b1, b2;
    if (type === 'high') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
    else { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
    b0 /= a0; b1 /= a0; b2 /= a0;
    const a1 = -2 * c / a0, a2 = (1 - alpha) / a0;
    const y = Float32Array.from(x);
    for (let p = 0; p < (passes || 1); p++) {
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let i = 0; i < y.length; i++) {
        const xi = y[i], yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = xi; y2 = y1; y1 = yi; y[i] = yi;
      }
    }
    return y;
  }
  function resample(x, fsIn, fsOut) {
    if (fsIn === fsOut) return Float32Array.from(x);
    const src = fsOut < fsIn ? biquad(x, fsIn, fsOut * 0.45, 'low', 2) : x;
    const n = Math.floor(x.length * fsOut / fsIn), y = new Float32Array(n), r = fsIn / fsOut;
    for (let i = 0; i < n; i++) {
      const p = i * r, i0 = Math.floor(p), f = p - i0, a = src[i0] || 0, b = src[i0 + 1] || 0;
      y[i] = a + (b - a) * f;
    }
    return y;
  }

  // ---------- FFT / STFT ----------
  const fftCache = {};
  function fftPlan(N) {
    if (fftCache[N]) return fftCache[N];
    const rev = new Uint32Array(N), bits = Math.log2(N);
    for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
    const cos = new Float64Array(N / 2), sin = new Float64Array(N / 2);
    for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / N); sin[i] = Math.sin(2 * Math.PI * i / N); }
    return (fftCache[N] = { rev, cos, sin });
  }
  function fft(re, im, inverse) {
    const N = re.length, { rev, cos, sin } = fftPlan(N);
    for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    const s = inverse ? 1 : -1;
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1, step = N / size;
      for (let i = 0; i < N; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = cos[k], wi = s * sin[k];
          const a = i + j, b = a + half;
          const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
    if (inverse) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
  }
  function sqrtHann(N) {
    const w = new Float64Array(N);
    for (let i = 0; i < N; i++) w[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
    return w;
  }
  /** Generic STFT filter: fn(specs[], frameCenter) edits spectra in place, returns output spectrum index source.
   *  inputs: array of channels; output: single channel built from fn's returned {re,im}. */
  function stftProcess(inputs, N, hop, fn) {
    const n = inputs[0].length, w = sqrtHann(N), y = new Float32Array(n), ws = new Float32Array(n);
    const bufs = inputs.map(() => ({ re: new Float64Array(N), im: new Float64Array(N) }));
    for (let start = -N / 2; start < n; start += hop) {
      for (let c = 0; c < inputs.length; c++) {
        const x = inputs[c], b = bufs[c];
        for (let i = 0; i < N; i++) { const k = start + i; b.re[i] = k >= 0 && k < n ? x[k] * w[i] : 0; b.im[i] = 0; }
        fft(b.re, b.im, false);
      }
      const out = fn(bufs, start + N / 2);
      fft(out.re, out.im, true);
      for (let i = 0; i < N; i++) {
        const k = start + i;
        if (k >= 0 && k < n) { y[k] += out.re[i] * w[i]; ws[k] += w[i] * w[i]; }
      }
    }
    for (let i = 0; i < n; i++) if (ws[i] > 1e-6) y[i] /= ws[i];
    return y;
  }

  /** Keep what is common to both channels (center-panned vocal). */
  function centerExtract(L, R, fs) {
    const N = fs > 32000 ? 2048 : 1024, H = N / 4;
    const out = { re: new Float64Array(N), im: new Float64Array(N) };
    return stftProcess([L, R], N, H, (b) => {
      const l = b[0], r = b[1];
      for (let k = 0; k < N; k++) {
        const lr = l.re[k], li = l.im[k], rr = r.re[k], ri = r.im[k];
        const pl = lr * lr + li * li, pr = rr * rr + ri * ri;
        const cross = lr * rr + li * ri; // Re(L R*)
        let m = pl + pr > 1e-12 ? Math.max(0, 2 * cross / (pl + pr)) : 0;
        m = m * m * m;
        out.re[k] = 0.5 * (lr + rr) * m; out.im[k] = 0.5 * (li + ri) * m;
      }
      return out;
    });
  }
  function channelsDiffer(L, R) {
    let d = 0, e = 0;
    for (let i = 0; i < L.length; i += 7) { const a = L[i] - R[i]; d += a * a; e += L[i] * L[i] + R[i] * R[i]; }
    return e > 0 && d / e > 0.01;
  }

  function median(a) { const s = Array.from(a).sort((p, q) => p - q); return s[s.length >> 1]; }

  // ---------- pitch tracking: YIN candidates + Viterbi ----------
  function trackPitch(x, fs, opts = {}) {
    const AFS = 16000, hop = 0.01, fmin = opts.fmin || 70, fmax = opts.fmax || 1000;
    let y = resample(x, fs, AFS);
    y = biquad(y, AFS, 60, 'high', 1);
    y = biquad(y, AFS, 2000, 'low', 1);
    const W = opts.W || 384, tauMin = Math.floor(AFS / fmax), tauMax = Math.ceil(AFS / fmin), span = W + tauMax;
    const nF = Math.max(0, Math.floor(y.length / (AFS * hop)));
    const K = 5;
    const candM = new Float32Array(nF * K).fill(NaN), candC = new Float32Array(nF * K).fill(9);
    const rms = new Float32Array(nF);
    const d = new Float32Array(tauMax + 2);
    for (let f = 0; f < nF; f++) {
      const c = Math.round(f * AFS * hop);
      // centre the analysis window on the frame time (the lagged copy reaches ~tau to the right)
      const s = Math.min(Math.max(0, c - (W >> 1) - 48), Math.max(0, y.length - span));
      if (s + span > y.length) continue;
      let e = 0;
      for (let j = 0; j < W; j++) e += y[s + j] * y[s + j];
      rms[f] = Math.sqrt(e / W);
      for (let tau = 1; tau <= tauMax; tau++) {
        let sum = 0;
        for (let j = 0; j < W; j++) { const dv = y[s + j] - y[s + j + tau]; sum += dv * dv; }
        d[tau] = sum;
      }
      let run = 0; d[0] = 1;
      for (let tau = 1; tau <= tauMax; tau++) { run += d[tau]; d[tau] = run > 0 ? d[tau] * tau / run : 1; }
      // local minima below 0.6, in order of tau
      const mins = [];
      for (let tau = tauMin; tau < tauMax; tau++) {
        if (d[tau] < 0.6 && d[tau] <= d[tau - 1] && d[tau] < d[tau + 1]) mins.push(tau);
      }
      const scored = mins.map((tau) => {
        let pen = 0; // prefer the first (shortest-period) dip unless a later one is clearly better
        for (const o of mins) if (o < tau && d[o] < d[tau] + 0.2) pen += 0.2;
        return { tau, c: d[tau] + pen };
      }).sort((p, q) => p.c - q.c).slice(0, K);
      scored.forEach((m, i) => {
        let tb = m.tau;
        const a = d[m.tau - 1], b = d[m.tau], cc = d[m.tau + 1], den = a - 2 * b + cc;
        if (den !== 0) tb = m.tau + 0.5 * (a - cc) / den;
        candM[f * K + i] = hzToMidi(AFS / tb);
        candC[f * K + i] = m.c;
      });
    }
    // adaptive energy gate
    const sorted = Array.from(rms).sort((p, q) => p - q);
    const floor = sorted.length ? sorted[Math.floor(sorted.length * 0.1)] : 0;
    const maxR = sorted.length ? sorted[sorted.length - 1] : 0;
    const gate = Math.min(Math.max(floor * 2.5, maxR * 0.015, 1e-4), maxR * 0.1);
    // Viterbi: state 0 = unvoiced, 1..K = candidates
    const S = K + 1;
    const cost = new Float64Array(nF * S).fill(Infinity), back = new Int8Array(nF * S);
    const obs = (f, s) => {
      if (s === 0) return rms[f] < gate ? 0 : 0.42;
      const cm = candM[f * K + s - 1];
      if (isNaN(cm)) return Infinity;
      return candC[f * K + s - 1] + (rms[f] < gate ? 1.5 : 0);
    };
    for (let s = 0; s < S; s++) cost[s] = obs(0, s);
    for (let f = 1; f < nF; f++) {
      for (let s = 0; s < S; s++) {
        const o = obs(f, s);
        if (o === Infinity) continue;
        let best = Infinity, bi = 0;
        for (let p = 0; p < S; p++) {
          const pc = cost[(f - 1) * S + p];
          if (pc === Infinity) continue;
          let t;
          if (s === 0 && p === 0) t = 0;
          else if (s === 0 || p === 0) t = 0.6;
          else {
            const dm = Math.abs(candM[f * K + s - 1] - candM[(f - 1) * K + p - 1]);
            t = dm < 0.5 ? dm * 0.1 : 0.05 + Math.min(dm, 14) * 0.07;
          }
          if (pc + t < best) { best = pc + t; bi = p; }
        }
        cost[f * S + s] = best + o; back[f * S + s] = bi;
      }
    }
    const midi = new Float32Array(nF).fill(NaN);
    if (nF) {
      let s = 0, bv = Infinity;
      for (let k = 0; k < S; k++) if (cost[(nF - 1) * S + k] < bv) { bv = cost[(nF - 1) * S + k]; s = k; }
      for (let f = nF - 1; f >= 0; f--) {
        if (s > 0) midi[f] = candM[f * K + s - 1];
        s = back[f * S + s];
      }
    }
    return { midi, hop, rms, gate };
  }

  /** Light smoothing, drop blips, bridge short dropouts inside sung notes. */
  function cleanTrack(midiIn, rms, gate) {
    const n = midiIn.length, out = new Float32Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (isNaN(midiIn[i])) continue;
      const w = [];
      for (let k = i - 1; k <= i + 1; k++) if (k >= 0 && k < n && !isNaN(midiIn[k])) w.push(midiIn[k]);
      out[i] = w.length === 2 ? midiIn[i] : median(w);
    }
    // bridge gaps up to 120 ms when pitch on both sides is close and there is still sound
    for (let i = 1; i < n; i++) {
      if (!isNaN(out[i]) || isNaN(out[i - 1])) continue;
      let j = i;
      while (j < n && isNaN(out[j])) j++;
      if (j < n && j - i <= 20 && Math.abs(out[j] - out[i - 1]) < 2.5) {
        let loud = true;
        if (rms) for (let k = i; k < j; k++) if (rms[k] < gate * 0.7) { loud = false; break; }
        if ((loud && (j - i <= 12 || Math.abs(out[j] - out[i - 1]) < 1.2)) || j - i <= 4) for (let k = i; k < j; k++) out[k] = out[i - 1] + (out[j] - out[i - 1]) * (k - i + 1) / (j - i + 1);
      }
      i = j;
    }
    const all = [];
    for (let i = 0; i < n; i++) if (!isNaN(out[i])) all.push(out[i]);
    const gm = all.length ? median(all) : 60;
    for (let i = 0; i < n; i++) {
      if (isNaN(out[i])) continue;
      let j = i;
      while (j < n && !isNaN(out[j])) j++;
      const rm = median(out.subarray(i, j));
      // drop blips, and runs far outside the singer's range (usually a bass note or instrument)
      if (j - i < 6 || rm < gm - 14 || rm > gm + 17) for (let k = i; k < j; k++) out[k] = NaN;
      i = j;
    }
    return out;
  }

  /** Notes from a vibrato-flattened curve with hysteresis; very short notes merge into a neighbour. */
  function segmentNotes(midi) {
    const n = midi.length, nf = new Int16Array(n).fill(-1), HOLD = 4, R = 5;
    const sm = new Float32Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (isNaN(midi[i])) continue;
      const w = [];
      for (let k = i - R; k <= i + R; k++) if (k >= 0 && k < n && !isNaN(midi[k])) w.push(midi[k]);
      sm[i] = median(w);
    }
    let i = 0;
    while (i < n) {
      if (isNaN(sm[i])) { i++; continue; }
      let j = i;
      while (j < n && !isNaN(sm[j])) j++;
      const head = [];
      for (let k = i; k < Math.min(j, i + 8); k++) head.push(sm[k]);
      let cur = Math.round(median(head)), cand = null, count = 0;
      for (let k = i; k < j; k++) {
        const r = Math.round(sm[k]);
        if (Math.abs(sm[k] - cur) > 0.6 && r !== cur) {
          if (r === cand) count++; else { cand = r; count = 1; }
          if (count >= HOLD) {
            cur = cand;
            for (let b = k - count + 1; b <= k; b++) nf[b] = cur;
            cand = null; count = 0; continue;
          }
        } else { cand = null; count = 0; }
        nf[k] = cur;
      }
      i = j;
    }
    const build = () => {
      const notes = [];
      for (let k = 0; k < n; k++) {
        if (nf[k] < 0) continue;
        const last = notes[notes.length - 1];
        if (last && last.end === k && last.midi === nf[k]) last.end = k + 1;
        else notes.push({ start: k, end: k + 1, midi: nf[k] });
      }
      return notes;
    };
    let notes = build();
    // merge notes shorter than 70 ms into the closer-pitched touching neighbour
    for (let pass = 0; pass < 2; pass++) {
      for (let q = 0; q < notes.length; q++) {
        const nt = notes[q];
        if (nt.end - nt.start >= 6) continue;
        const pv = q > 0 && notes[q - 1].end === nt.start ? notes[q - 1] : null;
        const nx = q + 1 < notes.length && notes[q + 1].start === nt.end ? notes[q + 1] : null;
        let to = null;
        if (pv && nx) to = Math.abs(pv.midi - nt.midi) <= Math.abs(nx.midi - nt.midi) ? pv : nx;
        else to = pv || nx;
        if (to) for (let k = nt.start; k < nt.end; k++) nf[k] = to.midi;
      }
      notes = build();
    }
    return { noteFrames: nf, notes, smooth: sm };
  }

  /** Gentle smoothing of the pitch curve used for pitch marks (keeps vibrato). */
  function smoothPitch(midi) {
    const n = midi.length, out = new Float32Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (isNaN(midi[i])) continue;
      let s = 0, c = 0;
      for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < n && !isNaN(midi[k])) { const w = 3 - Math.abs(k - i); s += midi[k] * w; c += w; }
      out[i] = s / c;
    }
    return out;
  }

  function pearson(a, b) {
    const n = a.length; let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
    return da && db ? num / Math.sqrt(da * db) : 0;
  }
  function detectKey(noteFrames) {
    const hist = new Array(12).fill(0);
    for (let i = 0; i < noteFrames.length; i++) if (noteFrames[i] >= 0) hist[noteFrames[i] % 12]++;
    const res = [];
    for (let t = 0; t < 12; t++) {
      const rot = hist.map((_, i) => hist[(i + t) % 12]);
      res.push({ tonic: t, mode: 'major', score: pearson(rot, KK_MAJOR) });
      res.push({ tonic: t, mode: 'minor', score: pearson(rot, KK_MINOR) });
    }
    return res.sort((p, q) => q.score - p.score);
  }

  function harmonyNote(lead, tonic, mode, voiceKey) {
    const v = VOICES[voiceKey];
    if (v.fixed !== undefined) return lead + v.fixed;
    const scale = SCALES[mode], rel = lead - tonic;
    let oct = Math.floor(rel / 12);
    const pc = ((rel % 12) + 12) % 12;
    let deg = 0, bestDist = 99;
    for (let i = 0; i < 7; i++) { const dist = Math.abs(scale[i] - pc); if (dist < bestDist) { bestDist = dist; deg = i; } }
    if (12 - pc < bestDist) { deg = 0; oct += 1; }
    let td = deg + v.steps;
    const tOct = oct + Math.floor(td / 7);
    td = ((td % 7) + 7) % 7;
    let target = tonic + tOct * 12 + scale[td];
    const iv = target - lead;
    if (iv < v.range[0]) target += v.range[0] - iv;
    if (iv > v.range[1]) target -= iv - v.range[1];
    return target;
  }

  /** Per-frame semitone shift, held through short gaps, with glides between notes. */
  function shiftCurve(noteFrames, tonic, mode, voiceKey, opts = {}) {
    const n = noteFrames.length, raw = new Float32Array(n);
    let last = NaN;
    for (let i = 0; i < n; i++) {
      if (noteFrames[i] >= 0) last = harmonyNote(noteFrames[i], tonic, mode, voiceKey) - noteFrames[i];
      raw[i] = last;
    }
    let first = NaN;
    for (let i = 0; i < n; i++) if (!isNaN(raw[i])) { first = raw[i]; break; }
    for (let i = 0; i < n && isNaN(raw[i]); i++) raw[i] = isNaN(first) ? 0 : first;
    const G = opts.glide === undefined ? 4 : opts.glide; // frames each side (~80 ms portamento)
    const w = [];
    for (let k = -G; k <= G; k++) w.push(0.5 + 0.5 * Math.cos(Math.PI * k / (G + 1)));
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0, c = 0;
      for (let k = -G; k <= G; k++) { const j = i + k; if (j >= 0 && j < n) { s += raw[j] * w[k + G]; c += w[k + G]; } }
      out[i] = s / c + (opts.detune || 0);
    }
    return out;
  }

  // continuous scale-degree mapping (used so the harmony glides along runs and ornaments)
  function degreePos(m, tonic, scale) {
    const rel = m - tonic, oct = Math.floor(rel / 12), pc = rel - oct * 12;
    let i = 6;
    for (let k = 0; k < 7; k++) { const hi = k < 6 ? scale[k + 1] : 12; if (pc >= scale[k] && pc < hi) { i = k; break; } }
    const hi = i < 6 ? scale[i + 1] : 12;
    return oct * 7 + i + (pc - scale[i]) / (hi - scale[i]);
  }
  function degreeMidi(d, tonic, scale) {
    const oct = Math.floor(d / 7), r = d - oct * 7, i = Math.floor(r), f = r - i;
    const hi = i < 6 ? scale[i + 1] : 12;
    return tonic + oct * 12 + scale[i] + f * (hi - scale[i]);
  }
  function windowMedian(a, i, R) {
    const w = [];
    for (let k = i - R; k <= i + R; k++) if (k >= 0 && k < a.length && !isNaN(a[k])) w.push(a[k]);
    return w.length ? median(w) : NaN;
  }
  /** Per-frame harmony shift (semitones) that follows fast runs continuously and locks to exact
   *  diatonic intervals on held notes. pitch = cleaned lead pitch (MIDI, NaN = unvoiced). */
  function harmonyShift(pitch, noteFrames, tonic, mode, voiceKey, opts = {}) {
    const n = pitch.length, v = VOICES[voiceKey], scale = SCALES[mode];
    const out = new Float32Array(n);
    if (v.fixed !== undefined) { out.fill(v.fixed + (opts.detune || 0)); return out; }
    const raw = new Float32Array(n).fill(NaN);
    // wide median ignores short ornaments (flicks, throat turns) but follows real note changes
    const mw = new Float32Array(n).fill(NaN);
    for (let i = 0; i < n; i++) if (!isNaN(pitch[i])) mw[i] = windowMedian(pitch, i, 4);
    const mv = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      if (isNaN(mw[i])) continue;
      const a = !isNaN(mw[i - 3]) ? mw[i - 3] : mw[i], b = !isNaN(mw[i + 3]) ? mw[i + 3] : mw[i];
      mv[i] = Math.min(1, Math.max(0, (Math.abs(b - a) - 0.4) / 0.4));
    }
    let R = NaN;
    for (let i = 0; i < n; i++) {
      if (isNaN(pitch[i])) { R = NaN; continue; }
      let w = 0;
      for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < n) w = Math.max(w, mv[k]);
      if (isNaN(R) || Math.abs(mw[i] - R) > 0.6) R = Math.round(mw[i]);
      const S = harmonyNote(R, tonic, mode, voiceKey) - R; // held note / ornament: exact interval, moves in parallel
      const mn = windowMedian(pitch, i, 1);
      const C = degreeMidi(degreePos(mn, tonic, scale) + v.steps, tonic, scale) - mn; // runs: follow the scale continuously
      raw[i] = (1 - w) * S + w * C;
    }
    // hold through gaps, then a light 3-frame smoothing
    let last = NaN, first = NaN;
    for (let i = 0; i < n; i++) if (!isNaN(raw[i])) { first = raw[i]; break; }
    for (let i = 0; i < n; i++) { if (!isNaN(raw[i])) last = raw[i]; else raw[i] = isNaN(last) ? (isNaN(first) ? 0 : first) : last; }
    for (let i = 0; i < n; i++) {
      const a = raw[Math.max(0, i - 1)], b = raw[i], c = raw[Math.min(n - 1, i + 1)];
      out[i] = 0.25 * a + 0.5 * b + 0.25 * c + (opts.detune || 0);
    }
    return out;
  }

  // ---------- vocal isolation ----------
  /** Harmonic mask around the tracked pitch. Returns { y, removed } (fraction of energy removed while singing). */
  function isolateVocal(x, fs, midi, hop) {
    const N = fs > 32000 ? 2048 : 1024, H = N / 4, binHz = fs / N;
    const out = { re: new Float64Array(N), im: new Float64Array(N) };
    let eIn = 0, eOut = 0;
    const y = stftProcess([x], N, H, (b, center) => {
      const s = b[0];
      const fi = Math.round(center / (fs * hop));
      const m = fi >= 0 && fi < midi.length ? midi[fi] : NaN;
      const voiced = !isNaN(m);
      const f0 = voiced ? midiToHz(m) : 0;
      for (let k = 0; k <= N / 2; k++) {
        const f = k * binHz;
        let g;
        if (voiced) {
          if (f < f0 * 0.75) g = 0.02;
          else {
            const h = f / f0, dist = Math.abs(h - Math.round(h)) * f0;
            const width = 22 + 0.035 * f;
            g = Math.exp(-(dist * dist) / (width * width));
            if (f > 5000) g = Math.max(g, 0.25);
          }
        } else {
          g = f > 2500 ? 0.45 : 0.08; // keep "s/ch" a little, drop music between words
        }
        const pr = s.re[k] * s.re[k] + s.im[k] * s.im[k];
        if (voiced) { eIn += pr; eOut += pr * g * g; }
        out.re[k] = s.re[k] * g; out.im[k] = s.im[k] * g;
        if (k > 0 && k < N / 2) { out.re[N - k] = out.re[k]; out.im[N - k] = -out.im[k]; }
      }
      return out;
    });
    return { y, removed: eIn > 0 ? 1 - eOut / eIn : 0 };
  }

  // ---------- TD-PSOLA ----------
  function pitchMarks(x, fs, midi, hop) {
    const hopS = fs * hop, n = x.length, U = Math.round(fs * 0.005), marks = [];
    const frameAt = (p) => Math.min(midi.length - 1, Math.max(0, Math.round(p / hopS)));
    const voicedAt = (p) => !isNaN(midi[frameAt(p)]);
    let lastP = Math.round(fs / 200);
    const periodAt = (p) => { const v = midi[frameAt(p)]; if (!isNaN(v)) lastP = fs / midiToHz(v); return lastP; };
    let pos = 0;
    while (pos < n) {
      if (!voicedAt(pos)) { marks.push({ pos, P: U, voiced: false }); pos += U; continue; }
      let fEnd = frameAt(pos);
      while (fEnd < midi.length && !isNaN(midi[fEnd])) fEnd++;
      const runEnd = Math.min(n - 1, Math.round(fEnd * hopS));
      let P = periodAt(pos), iMax = pos, iMin = pos;
      const lim = Math.min(n - 1, pos + Math.round(P));
      for (let i = pos; i <= lim; i++) { if (x[i] > x[iMax]) iMax = i; if (x[i] < x[iMin]) iMin = i; }
      const sign = Math.abs(x[iMax]) >= Math.abs(x[iMin]) ? 1 : -1;
      let m = sign > 0 ? iMax : iMin;
      marks.push({ pos: m, P, voiced: true });
      while (true) {
        P = periodAt(m);
        const cand = m + P;
        if (cand >= runEnd) break;
        const w = Math.max(1, Math.round(P * 0.15)), L = Math.round(P * 0.5);
        let bi = Math.round(cand), bv = -Infinity;
        const lo = Math.max(m + Math.round(P * 0.7), Math.round(cand) - w), hi = Math.min(n - 1 - L, Math.round(cand) + w);
        for (let i = lo; i <= hi; i++) {
          // match the waveform around the previous mark (keeps marks on the same point of each cycle)
          let c = 0;
          for (let k = -L; k <= L; k += 2) { const a = m + k; if (a >= 0) c += x[a] * x[i + k]; }
          c += 0.15 * sign * x[i] * Math.abs(x[m]) * L; // slight pull to the peak
          if (c > bv) { bv = c; bi = i; }
        }
        m = bi;
        marks.push({ pos: m, P: periodAt(m), voiced: true });
      }
      pos = Math.max(pos + 1, Math.round(m + periodAt(m)));
    }
    return marks;
  }

  function psola(x, fs, marks, shift, hop, opts = {}) {
    const n = x.length, hopS = fs * hop;
    const uGain = opts.unvoicedGain === undefined ? 0.35 : opts.unvoicedGain;
    const delay = Math.round((opts.delayMs || 0) * fs / 1000);
    const y = new Float32Array(n), wsum = new Float32Array(n);
    if (!marks.length) return y;
    // distance (in marks) to the edge of each voiced run, for soft onsets/offsets
    const M = marks.length, edge = new Int16Array(M).fill(99);
    for (let i = 0, run = 0; i < M; i++) { run = marks[i].voiced ? run + 1 : 0; edge[i] = Math.min(edge[i], run); }
    for (let i = M - 1, run = 0; i >= 0; i--) { run = marks[i].voiced ? run + 1 : 0; edge[i] = Math.min(edge[i], run); }
    const taper = [0, 0.45, 0.75, 0.92];
    let k = 0, t = marks[0].pos;
    while (t < n) {
      while (k + 1 < M && Math.abs(marks[k + 1].pos - t) <= Math.abs(marks[k].pos - t)) k++;
      const mk = marks[k], L = Math.max(2, Math.round(mk.P));
      let ratio = 1, gain = 1;
      if (mk.voiced) {
        const fi = Math.min(shift.length - 1, Math.max(0, Math.round(mk.pos / hopS)));
        ratio = Math.pow(2, shift[fi] / 12);
        if (ratio < 1) gain = Math.pow(ratio, -0.35);
        if (edge[k] < taper.length) gain *= taper[edge[k]] + (1 - taper[edge[k]]) * uGain;
      } else { gain = uGain; t = Math.max(t - mk.P, mk.pos); }
      const ti = Math.round(t) + delay;
      for (let i = -L; i <= L; i++) {
        const si = mk.pos + i, oi = ti + i;
        if (si < 0 || si >= n || oi < 0 || oi >= n) continue;
        const w = 0.5 * (1 + Math.cos(Math.PI * i / L));
        y[oi] += x[si] * w * gain; wsum[oi] += w;
      }
      if (mk.voiced) t += mk.P / ratio;
      else if (k + 1 < M) { k++; t = Math.max(t + 1, marks[k].voiced ? t + mk.P : marks[k].pos); }
      else t += mk.P;
    }
    for (let i = 0; i < n; i++) if (wsum[i] > 1) y[i] /= wsum[i];
    return y;
  }

  // ---------- guide tone ("oo") ----------
  function frameEnvelope(x, fs, midi, hop) {
    const hopS = Math.round(fs * hop), n = midi.length, env = new Float32Array(n);
    let mx = 0;
    for (let f = 0; f < n; f++) {
      if (isNaN(midi[f])) continue;
      let e = 0; const s = f * hopS - hopS, end = Math.min(x.length, s + 3 * hopS);
      for (let i = Math.max(0, s); i < end; i++) e += x[i] * x[i];
      env[f] = Math.sqrt(e / (3 * hopS)); if (env[f] > mx) mx = env[f];
    }
    if (mx > 0) for (let f = 0; f < n; f++) env[f] = Math.pow(env[f] / mx, 0.7);
    // fades so notes start/stop softly
    const sm = new Float32Array(n);
    let a = 0;
    for (let f = 0; f < n; f++) { a += (env[f] - a) * (env[f] > a ? 0.5 : 0.35); sm[f] = a; }
    return sm;
  }
  function synthGuide(n, fs, midi, shift, env, hop) {
    const y = new Float32Array(n), hopS = fs * hop, HM = 18;
    const F = [[330, 1, 80], [850, 0.45, 100], [2300, 0.12, 150]]; // "oo" formants
    const amp = (f) => { let a = 0.04; for (const [c, g, bw] of F) a += g / (1 + Math.pow((f - c) / bw, 2)); return a; };
    // per-frame f0 (harmony) and harmonic amplitudes
    const nF = midi.length, f0s = new Float32Array(nF), amps = new Float32Array(nF * HM);
    let lastM = NaN;
    for (let f = 0; f < nF; f++) if (!isNaN(midi[f])) { lastM = midi[f]; break; }
    if (isNaN(lastM)) return y;
    for (let f = 0; f < nF; f++) {
      if (!isNaN(midi[f])) lastM = midi[f];
      const f0 = midiToHz(lastM + (shift[f] || 0));
      f0s[f] = f0;
      const H = Math.min(HM, Math.floor(5000 / f0));
      for (let h = 1; h <= H; h++) amps[f * HM + h - 1] = amp(h * f0) / Math.sqrt(h);
    }
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const fp = i / hopS, a = Math.min(nF - 1, Math.floor(fp)), b = Math.min(nF - 1, a + 1), fr = fp - Math.floor(fp);
      const e = env[a] + (env[b] - env[a]) * fr;
      const f0 = f0s[a] + (f0s[b] - f0s[a]) * fr;
      phase += 2 * Math.PI * f0 / fs;
      if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
      if (e < 1e-3) continue;
      const s1 = Math.sin(phase), c2 = 2 * Math.cos(phase);
      let sPrev = 0, sCur = s1, s = 0;
      const ba = a * HM, bb = b * HM;
      for (let h = 0; h < HM; h++) {
        const am = amps[ba + h] + (amps[bb + h] - amps[ba + h]) * fr;
        if (am === 0) break;
        s += sCur * am;
        const nx = c2 * sCur - sPrev; sPrev = sCur; sCur = nx;
      }
      y[i] = 0.32 * e * s;
    }
    return y;
  }

  function encodeWav(channels, fs) {
    const nCh = channels.length, len = channels[0].length;
    const buf = new ArrayBuffer(44 + len * nCh * 2), v = new DataView(buf);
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
    resample, fft, centerExtract, channelsDiffer, trackPitch, cleanTrack, segmentNotes, smoothPitch, detectKey,
    harmonyNote, shiftCurve, harmonyShift, isolateVocal, pitchMarks, psola, frameEnvelope, synthGuide, encodeWav,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = DSP;
  else root.DSP = DSP;
})(typeof self !== 'undefined' ? self : this);
