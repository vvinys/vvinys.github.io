/* Runs the heavy DSP off the main thread. */
importScripts('dsp.js?v=5');

let st = null;

self.onmessage = (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'analyze') {
      const ch = msg.channels, fs = msg.sampleRate;
      let src, stereoCenter = false;
      if (msg.separated) {
        src = ch.length > 1 ? ch[0].map((v, i) => 0.5 * (v + ch[1][i])) : ch[0];
      } else if (ch.length > 1 && DSP.channelsDiffer(ch[0], ch[1])) {
        self.postMessage({ type: 'progress', text: 'กำลังแยกเสียงร้องออกจากดนตรี…' });
        src = DSP.centerExtract(ch[0], ch[1], fs);
        stereoCenter = true;
      } else {
        src = ch.length > 1 ? ch[0].map((v, i) => 0.5 * (v + ch[1][i])) : ch[0];
      }
      self.postMessage({ type: 'progress', text: 'กำลังฟังโน้ตเสียงร้อง…' });
      const tr = DSP.trackPitch(src, fs);
      const pitch = DSP.cleanTrack(tr.midi, tr.rms, tr.gate);
      const seg = DSP.segmentNotes(pitch);
      self.postMessage({ type: 'progress', text: 'กำลังเก็บเฉพาะเสียงร้อง…' });
      const iso = DSP.isolateVocal(src, fs, pitch, tr.hop);
      const music = msg.separated ? false : (stereoCenter || iso.removed > 0.18);
      st = { fs, src, iso: iso.y, pitch, seg, hop: tr.hop, marks: {}, env: {} };
      self.postMessage({
        type: 'analyzed', hop: tr.hop, pitch, notes: seg.notes,
        keys: DSP.detectKey(seg.noteFrames).slice(0, 3),
        voicedFrames: seg.noteFrames.reduce((a, v) => a + (v >= 0 ? 1 : 0), 0),
        music, stereoCenter, separated: !!msg.separated,
      });
    } else if (msg.type === 'render') {
      if (!st) throw new Error('ยังไม่ได้วิเคราะห์เสียง');
      const { tonic, mode, voices, style, removeMusic, natural, id } = msg;
      const key = removeMusic ? 'iso' : 'src';
      const x = st[key];
      if (!st.marks[key]) st.marks[key] = DSP.pitchMarks(x, st.fs, DSP.smoothPitch(st.pitch), st.hop);
      if (!st.env[key]) st.env[key] = DSP.frameEnvelope(x, st.fs, st.pitch, st.hop);
      const detunes = [0.08, -0.07, 0.1, -0.09, 0.06], delays = [16, 24, 20, 28, 12];
      const out = voices.map((v, i) => {
        self.postMessage({ type: 'progress', text: 'กำลังสร้างเสียงคอรัส ' + DSP.VOICES[v].label + '…' });
        const shift = DSP.harmonyShift(st.pitch, st.seg.noteFrames, tonic, mode, v, { detune: natural && style === 'voice' ? detunes[i % 5] : 0 });
        const y = style === 'guide'
          ? DSP.synthGuide(x.length, st.fs, st.pitch, shift, st.env[key], st.hop)
          : DSP.psola(x, st.fs, st.marks[key], shift, st.hop, {
            delayMs: natural ? delays[i % 5] : 0,
            unvoicedGain: removeMusic ? 0.7 : 0.35,
          });
        const notes = st.seg.notes.map((n) => ({ start: n.start, end: n.end, midi: DSP.harmonyNote(n.midi, tonic, mode, v) }));
        return { voice: v, samples: y, notes };
      });
      self.postMessage({ type: 'rendered', id, out }, out.map((o) => o.samples.buffer));
    }
  } catch (err) {
    self.postMessage({ type: 'error', text: String((err && err.message) || err) });
  }
};
