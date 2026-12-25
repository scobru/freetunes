// The text a person pastes into their own LLM to get a Walzer song, and the way back from its answer to code.

/** Every sound name the prompt may offer: Walzer's synths plus the recordings shipped in `public/walzer/audio`. */
export const SOUNDS = {
  "synth presets": "keys bell bass sub lead pluck pad kickSynth snareSynth hatSynth clap",
  "raw synth waves and noise": "sine triangle sawtooth square pulse supersaw white pink brown",
  "drum kit": "bd sd hh oh cp rim cr rd lt mt ht cb sh tb pulseKick",
  "more drums": "kick kick808 kickSoft snare snareSoft snareElectronic hat openhat crash tom snap swoosh shaker rimclick",
  "recorded instruments": "piano marimba kalimba glass voxAh voxOh voxEh voxOo",
};

export const MAX_SECONDS = 360;

/** Walzer's language reference, at the commit the studio is built from (scripts/walzer-editor.sh): move both together. */
export const REFERENCE = "https://raw.githubusercontent.com/DominikScholz/walzer/45fb9de26cd9ab716c5fda67b9acb0ff6dddb4ea/docs/API.md";

export const EXAMPLE = `import { chord, degree, note, rand, sine, song, sound } from "walzerjs";

const changes = "<Am7 Fmaj7 Cmaj7 G>";

const kick = sound("bd ~ ~ bd ~ ~ bd ~").gain(0.8).during("8-40 48-64");
const snare = sound("~ sd ~ sd").gain(0.5).room(0.15).during("8-40 48-64");
const hats = sound("hh*8").gain(0.3).accent("1 .6 .8 .6").pan(rand.range(0.4, 0.6)).during("16-40 48-64");
const bass = chord(changes).rootNotes(2).struct("x ~ ~ x ~ ~ x ~").sound("bass").gain(0.25).duck(0.4, 0.15).during("8-60");
const keys = chord(changes).voicing().struct("x@3 x@5").sound("piano").gain(0.3).room(0.3);
const pad = chord(changes).voicing().sound("pad").gain(0.05).lpf(sine.slow(16).range(600, 2400)).room(0.4).during("16-64");
const tune = degree("<[0 ~ 2 4] [5 4 2 ~] [4 ~ 2 0] [1 ~ ~ ~]>").scale("A4:minor").sound("pluck").gain(0.12)
  .delay(0.25).delaysync(3 / 16).delayfeedback(0.35).during("24-40 48-60");

export default song(
  { title: "Paper boats", bpm: 96, bars: 64, seed: 3, loop: false, tail: 6 },
  { kick, snare, hats, bass, keys, pad, tune },
);`;

/** `wish`: what the person typed about the track they want; empty means the LLM should ask. */
export const buildPrompt = (wish: string) => `You are a composer. Write one original piece of music as code for Walzer, a small JavaScript music library.

## The track I want
${wish.trim() || "Ask me in one short message about genre, mood and tempo, then write the song."}

## Rules
- Answer with ONE JavaScript code block that holds the whole song, and nothing else that is code.
- Compose something new. Do not reproduce or imitate the melody of an existing song.
- Full language reference: ${REFERENCE} - read it first if you can open links. If you cannot, what follows is enough.
- Use only functions and methods from this message or that reference, and only the sounds listed below: the reference names more sounds, but they do not play here. Walzer is NOT Strudel or Tidal: do not use names you remember from them (no s(), n(), setcps(), $:).
- No samples(), no .bank(), no network, no other imports.
- Length: 2 to 3 minutes. Seconds = bars * 240 / bpm, and at most ${MAX_SECONDS}. At most 32 tracks.
- Give it a real arrangement with .during(): intro, build, main part, break, ending. Vary the melody between sections.
- Keep levels moderate so the mix does not clip: drums 0.3-0.8, bass 0.2-0.3, piano 0.2-0.4, synths 0.05-0.15.

## Shape of a song
Each track is a constant. song(options, tracks) is the default export. A bar has 4 beats; bars count from 0.
Options: title, bpm (20-999), bars, seed (fixes the random choices), loop: false, tail (seconds to ring out, 0-15).

## Starting a part (the string is one bar and repeats every bar)
- note("c3 e3 [g3 c4]") pitches by name (c4 is middle C, sharps f#2, flats eb3)
- sound("bd ~ sd ~") drums by name
- degree("0 2 4").scale("A3:minor") scale degrees, 0 is the root. Scales: major, minor, dorian, phrygian, lydian, mixolydian, harmonic minor, major pentatonic, minor pentatonic, minor blues
- chord("<Dm7 G7 Cmaj7>") chord symbols: C Cm C6 Cm6 C7 Cmaj7 Cm7 Cdim Cm7b5 Caug Csus2 Csus4 Cadd9 C9 Cmaj9 Cm9, slash bass D/F#
- stack(partA, partB) several parts as one track

## Notation inside the strings
- "a b c" steps share the bar evenly; "~" is a rest; "[a b]" a group in one step
- "<a b>" one item per bar, in turn; "[a, b]" together; "a _ _" holds
- "a*2" twice in its step; "a@3" three times as long; "a!3" three steps; "a?" plays half the time
- "bd(3,8)" 3 hits spread over 8 steps; "bd:2" variant 2 of a sound

## Methods (chain them; each returns a new part)
- Sound: .sound("piano") for note, degree and chord parts
- Time: .during("0-8 16-24") only these bars, end excluded; .fast(2) .slow(2) .late(bars) .early(bars) .swing(0.2, 4) .nudge(seconds)
- Rhythm: .struct("x ~ x x") .arp("0 1 2 1") .mask("1 0 1 1") .ply(2) .rev() .prob(0.7) .every(4, (p) => p.rev()) .off(0.125, (p) => p.add(7))
- Pitch: .add(n) .transpose(semitones); for chords .voicing() .rootNotes(2) .anchor("c5") .inversion(1)
- Level: .gain(0.5) .accent("1 .6 .8 .6") .humanize(0.2) .duck(0.4, 0.15) dips under the kick; .gate(0.8) note length
- Envelope: .adsr(attack, decay, sustain, release) .attack(s) .release(s)
- Filter: .lpf(hz) .lpq(resonance) .lpenv(octaves) .lpdecay(s) .hpf(hz) .bpf(hz)
- Colour: .unison(5) .detune(0.2) .vib(hz, depth) .fm(amount, ratio) .shape(0.2) .distort(0.3) .crush(bits) .chorus(0.3) .phaser(hz, depth) .tremolo(hz, depth)
- Space: .pan(0.5) from 0 to 1; .room(send) .roomsize(2); .delay(send) .delaysync(3 / 16) .delayfeedback(0.35)
Any setting also takes a notation string (.gain("0.8 0.5")) or a signal: sine, saw, tri, square, rand, perlin with .range(low, high) and .slow(bars), such as .lpf(sine.slow(8).range(400, 2000)).

## Sounds (use only these names)
${Object.entries(SOUNDS).map(([k, v]) => `- ${k}: ${v.split(" ").join(", ")}`).join("\n")}

## A complete example (for the syntax, do not copy its music)
\`\`\`js
${EXAMPLE}
\`\`\`
`;

/** What to send back to the LLM when its song did not work. */
export const buildFix = (problem: string) =>
  `The Walzer song did not work:\n\n${problem}\n\nFix it using only what my first message allows, and answer with the whole corrected song in one JavaScript code block.`;

/** The song in a pasted answer: the fenced block that holds a `song(` call, or the text itself when nothing is fenced. */
export function extractCode(text: string): string {
  const blocks = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  return (blocks.filter((b) => /\bsong\s*\(/.test(b)).pop() ?? blocks[0] ?? text).trim();
}
