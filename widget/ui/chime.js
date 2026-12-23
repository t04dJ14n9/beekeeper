// Two soft plucked notes, like a kalimba, made here so that no sound file is needed.
// They rise when an agent waits for the user, and settle back down, more quietly, when one has finished.
const NOTES = { waiting: [587.33, 880], finished: [739.99, 587.33] }; // D5 A5, and F#5 D5: all from one chord
// Each partial: how many times the note's frequency, how loud, and how long it rings in seconds.
const PARTIALS = [[1, 1, 0.9], [2, 0.16, 0.45], [3.01, 0.06, 0.2], [5.4, 0.05, 0.05]];

export function chime(context, waiting) {
  const loudness = waiting ? 0.16 : 0.1;
  NOTES[waiting ? 'waiting' : 'finished'].forEach((note, index) => {
    const start = context.currentTime + 0.03 + index * 0.14;
    for (const [times, share, rings] of PARTIALS) {
      const tone = new OscillatorNode(context, { frequency: note * times });
      const level = new GainNode(context, { gain: 0 });
      level.gain.setValueAtTime(0, start);
      level.gain.linearRampToValueAtTime(loudness * share, start + 0.006);
      level.gain.setTargetAtTime(0, start + 0.006, rings / 4);
      tone.connect(level).connect(context.destination);
      tone.start(start);
      tone.stop(start + rings * 1.6);
    }
  });
}
