/* Runs the heavy DSP off the main thread. */
importScripts('dsp.js');

let state = null; // { x, fs, clean, seg, hop, marks }

self.onmessage = (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'analyze') {
      const x = msg.samples, fs = msg.sampleRate;
      self.postMessage({ type: 'progress', text: 'กำลังฟังโน้ตเสียงร้อง…' });
      const tr = DSP.trackPitch(x, fs);
      const clean = DSP.cleanTrack(tr.midi);
      const seg = DSP.segmentNotes(clean);
      self.postMessage({ type: 'progress', text: 'กำลังหาจังหวะคลื่นเสียง…' });
      const marks = DSP.pitchMarks(x, fs, clean, tr.hop);
      state = { x, fs, clean, seg, hop: tr.hop, marks };
      const keys = DSP.detectKey(seg.noteFrames).slice(0, 3);
      self.postMessage({
        type: 'analyzed',
        hop: tr.hop,
        pitch: clean,
        notes: seg.notes,
        keys,
        voicedFrames: seg.noteFrames.reduce((a, v) => a + (v >= 0 ? 1 : 0), 0),
      });
    } else if (msg.type === 'render') {
      if (!state) throw new Error('ยังไม่ได้วิเคราะห์เสียง');
      const { tonic, mode, voices, id } = msg;
      const out = [];
      for (const v of voices) {
        self.postMessage({ type: 'progress', text: 'กำลังสร้างเสียง ' + DSP.VOICES[v].label + '…' });
        const shift = DSP.shiftCurve(state.seg.noteFrames, tonic, mode, v);
        const y = DSP.psola(state.x, state.fs, state.marks, shift, state.hop);
        const notes = state.seg.notes.map((n) => ({ start: n.start, end: n.end, midi: DSP.harmonyNote(n.midi, tonic, mode, v) }));
        out.push({ voice: v, samples: y, notes });
      }
      self.postMessage({ type: 'rendered', id, out }, out.map((o) => o.samples.buffer));
    }
  } catch (err) {
    self.postMessage({ type: 'error', text: String(err && err.message || err) });
  }
};
