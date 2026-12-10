// Note name <-> MIDI number mapping and keyboard geometry.
// MIDI 60 = C4 (middle C).

export const NOTE_CLASSES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export const BLACK_PITCH_CLASSES = new Set([1, 3, 6, 8, 10]);

export function isBlack(midi) {
  return BLACK_PITCH_CLASSES.has(((midi % 12) + 12) % 12);
}

export function midiToName(midi) {
  const m = Math.round(midi);
  const pc = ((m % 12) + 12) % 12;
  const octave = Math.floor(m / 12) - 1;
  return `${NOTE_CLASSES[pc]}${octave}`;
}

const NAME_TO_MIDI = new Map();
for (let midi = 0; midi <= 127; midi++) {
  NAME_TO_MIDI.set(midiToName(midi), midi);
}

// Accepts "C4", "c#4", "Db5", "A3" (sharp/flat, case-insensitive).
export function nameToMidi(name) {
  if (typeof name !== 'string') throw new TypeError('note name must be a string');
  const raw = name.trim();
  const m = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(raw);
  if (!m) throw new Error(`Unrecognized note name: ${name}`);
  const letter = m[1].toUpperCase();
  const accidental = m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0;
  const octave = Number(m[3]);
  const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[letter];
  const midi = (octave + 1) * 12 + base + accidental;
  if (midi < 0 || midi > 127) throw new Error(`Note out of MIDI range: ${name}`);
  return midi;
}

// Default rendered keyboard: C3 (48) .. C6 (84), 37 keys (22 white + 15 black).
export const DEFAULT_KEYBOARD = { lowMidi: 48, highMidi: 84 };

export function buildKeyLayout(lowMidi = DEFAULT_KEYBOARD.lowMidi, highMidi = DEFAULT_KEYBOARD.highMidi) {
  const keys = [];
  let whiteIndex = 0;
  for (let midi = lowMidi; midi <= highMidi; midi++) {
    const black = isBlack(midi);
    const key = {
      midi,
      name: midiToName(midi),
      black,
      // White keys get sequential slots; black keys position by the white key
      // immediately to their left (whiteIndex counts whites before this midi).
      whiteIndex: black ? whiteIndex - 1 : whiteIndex,
    };
    keys.push(key);
    if (!black) whiteIndex += 1;
  }
  const whiteCount = keys.filter((k) => !k.black).length;
  for (const k of keys) {
    if (k.black) {
      // Place black key on the boundary between whiteIndex and whiteIndex+1.
      k.leftWhite = k.whiteIndex + 1; // 0-based white slot of the white key to its left + ... see view
    }
    k.whiteCount = whiteCount;
  }
  return { keys, whiteCount, lowMidi, highMidi };
}

export const PIANO_LABELS = ['琴一 · Piano I', '琴二 · Piano II'];
export const PIANO_SHORT = ['琴一', '琴二'];
export const PIANO_COLORS = ['#2f7df6', '#f08a1e'];
