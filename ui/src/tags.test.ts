// Run with: node --test src/tags.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { peaksOf, readTags, wavePath } from "./tags.ts";

const enc = new TextEncoder();
const cat = (...parts: (number[] | Uint8Array)[]) => new Uint8Array(parts.flatMap((p) => [...p]));
const be32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const frame = (id: string, body: Uint8Array) => cat(enc.encode(id), be32(body.length), [0, 0], body);
const utf16 = (s: string) => cat([0xff, 0xfe], [...s].flatMap((c) => [c.charCodeAt(0), 0]));

function id3v23(): Uint8Array {
  const frames = cat(
    frame("TIT2", cat([3], enc.encode("Canzone è"))),
    frame("TPE1", cat([1], utf16("Artista"))),
    frame("TALB", cat([0], enc.encode("Album"))),
    frame("TRCK", cat([0], enc.encode("3/12"))),
    frame("APIC", cat([0], enc.encode("image/png"), [0, 3], enc.encode("desc"), [0], [1, 2, 3])),
  );
  const n = frames.length;
  return cat(enc.encode("ID3"), [3, 0, 0], [(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127], frames, [0xff, 0xfb]);
}

test("reads ID3v2.3 text frames and the cover", () => {
  const t = readTags(id3v23());
  assert.equal(t.title, "Canzone è");
  assert.equal(t.artist, "Artista");
  assert.equal(t.album, "Album");
  assert.equal(t.track, 3);
  assert.equal(t.cover?.mime, "image/png");
  assert.deepEqual([...t.cover!.data], [1, 2, 3]);
});

test("reads an id3 chunk inside a WAV", () => {
  const tag = id3v23(), le = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];
  const wav = cat(enc.encode("RIFF"), le(0), enc.encode("WAVE"), enc.encode("data"), le(2), [0, 0], enc.encode("id3 "), le(tag.length), tag);
  assert.equal(readTags(wav).title, "Canzone è");
});

test("no tags gives an empty object", () => assert.deepEqual(readTags(new Uint8Array([0xff, 0xfb, 0x90, 0])), {}));

test("peaks are normalised to one char per slice", () => {
  const p = peaksOf([Float32Array.from({ length: 6400 }, (_, i) => (i < 3200 ? 0.5 : 0.25))], 4);
  assert.equal(p, "__gg");
  assert.equal(wavePath("A_").split("M").length, 3);
});
