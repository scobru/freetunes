// Run with: node --test src/zip.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { unzip } from "./zip.ts";

/** A minimal ZIP: stored and deflated entries, sizes only in the central directory (as with data descriptors). */
function zip(entries: { name: string; data: Uint8Array; deflate?: boolean }[]) {
  const enc = new TextEncoder(), locals: number[] = [], central: number[] = [];
  const u16 = (n: number) => [n & 255, n >> 8], u32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];
  for (const e of entries) {
    const name = enc.encode(e.name), body = e.deflate ? deflateRawSync(e.data) : e.data, at = locals.length, method = e.deflate ? 8 : 0;
    locals.push(...u32(0x04034b50), ...u16(20), ...u16(8), ...u16(method), ...u32(0), ...u32(0), ...u32(0), ...u32(0), ...u16(name.length), ...u16(0), ...name, ...body);
    central.push(...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(8), ...u16(method), ...u32(0), ...u32(0), ...u32(body.length), ...u32(e.data.length),
      ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(at), ...name);
  }
  return new Uint8Array([...locals, ...central, ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length),
    ...u32(central.length), ...u32(locals.length), ...u16(0)]);
}

test("unzip reads stored and deflated entries in name order, skipping folders", async () => {
  const song = new Uint8Array(4000).map((_, i) => i % 7);
  const files = await unzip(zip([
    { name: "Album/10 - b.mp3", data: song, deflate: true },
    { name: "Album/", data: new Uint8Array() },
    { name: "Album/2 - a.mp3", data: new Uint8Array([1, 2, 3]) },
    { name: "__MACOSX/._x", data: new Uint8Array([9]) },
  ]));
  assert.deepEqual(files.map((f) => f.name), ["2 - a.mp3", "10 - b.mp3"]);
  assert.deepEqual(new Uint8Array(await files[0].arrayBuffer()), new Uint8Array([1, 2, 3]));
  assert.deepEqual(new Uint8Array(await files[1].arrayBuffer()), song);
});

test("unzip refuses what is not a ZIP", async () => {
  await assert.rejects(unzip(new Uint8Array(100)), /Not a ZIP/);
});
