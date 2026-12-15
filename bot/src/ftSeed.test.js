import test from "node:test";
import assert from "node:assert/strict";
import { releaseChunks, copyrightTargets, seedPass, MAX_IDS } from "./ftSeed.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const id = (n, len = 43) => { let s = ""; for (let k = n; k > 0; k = Math.floor(k / 58)) s = B58[k % 58] + s; return s.padStart(len, "1"); }; // valid base58, unique per n
const state = (meta) => JSON.stringify({ meta_json: JSON.stringify(meta) });
const track = (...ids) => ({ title: "t", chunks: ids.map((a) => ({ a })) });

test("releaseChunks: cover and audio, in order, deduplicated, cover not repeated in chunks", () => {
  const r = releaseChunks(state({ cover: { addr: id(1) }, tracks: [track(id(2), id(3)), track(id(3), id(4), id(1))] }));
  assert.deepEqual(r, { cover: id(1), chunks: [id(2), id(3), id(4)] });
});

test("releaseChunks: no cover is fine, 44-char ids are accepted", () => {
  assert.deepEqual(releaseChunks(state({ tracks: [track(id(5, 44))] })), { chunks: [id(5, 44)] });
});

test("releaseChunks: tombstone, garbage and missing tracks name nothing", () => {
  assert.deepEqual(releaseChunks(state({ deleted: true, cover: { addr: id(1) }, tracks: [track(id(2))] })), { chunks: [] });
  assert.deepEqual(releaseChunks("not json"), { chunks: [] });
  assert.deepEqual(releaseChunks(JSON.stringify({ meta_json: "{oops" })), { chunks: [] });
  assert.deepEqual(releaseChunks(JSON.stringify({})), { chunks: [] });
  assert.deepEqual(releaseChunks(state({ cover: { addr: id(1) } })), { chunks: [] });
  assert.deepEqual(releaseChunks(state({ tracks: "x" })), { chunks: [] });
});

test("releaseChunks: bad ids are dropped (length, alphabet 0OIl, non-string), bad tracks tolerated", () => {
  const bad = [id(1, 42), id(1, 45), "0" + id(1).slice(1), "O" + id(1).slice(1), "I" + id(1).slice(1), "l" + id(1).slice(1), 7, null, { a: 1 }];
  const r = releaseChunks(state({ cover: { addr: "short" }, tracks: [null, 3, { chunks: "x" }, { chunks: [null, ...bad.map((a) => ({ a })), { a: id(9) }] }] }));
  assert.deepEqual(r, { chunks: [id(9)] });
});

test("releaseChunks: caps ids per release", () => {
  const many = Array.from({ length: MAX_IDS + 50 }, (_, i) => id(i + 1));
  assert.equal(releaseChunks(state({ tracks: [track(...many)] })).chunks.length, MAX_IDS);
  const withCover = releaseChunks(state({ cover: { addr: id(99999) }, tracks: [track(...many)] }));
  assert.equal(withCover.chunks.length + 1, MAX_IDS);
});

test("copyrightTargets: only kind copyright, other kinds and garbage ignored", () => {
  const rep = (target, kind) => ({ target, kind });
  const text = JSON.stringify({ reports: { "a:0:x": rep("a", "copyright"), "b:0:x": rep("b", "spam"), "c:0:x": rep("c", "copyright"), "a:1:y": rep("a", "copyright"), "d:0:x": { target: "d" }, "e:0:x": null, "f:0:x": { kind: "copyright" } } });
  assert.deepEqual([...copyrightTargets(text)].sort(), ["a", "c"]);
  assert.equal(copyrightTargets("nope").size, 0);
  assert.equal(copyrightTargets("{}").size, 0);
  assert.equal(copyrightTargets("null").size, 0);
});

// fakes: states by instance, chunk sizes by id (fail = ids that throw), calls recorded
function net({ states, sizes = {}, fail = new Set() }) {
  const calls = { state: [], chunk: [] };
  return {
    calls,
    getState: async (i) => { calls.state.push(i); if (!(i in states)) throw new Error("timeout"); return states[i]; },
    getChunk: async (c) => { calls.chunk.push(c); if (fail.has(c)) throw new Error("timeout"); return sizes[c] ?? 10; },
  };
}
const rel = (instance, ts = 1) => ({ instance, ts });
const limits = { perPass: 10, maxBytes: 1e9 };

test("seedPass: fetches cover and audio, marks done, tallies", async () => {
  const n = net({ states: { r1: state({ cover: { addr: id(1) }, tracks: [track(id(2), id(3))] }) }, sizes: { [id(1)]: 5, [id(2)]: 100, [id(3)]: 200 } });
  const out = await seedPass({ releases: [rel("r1", 7)], limits, ...n });
  assert.deepEqual(n.calls.chunk, [id(1), id(2), id(3)]);
  assert.equal(out.fetched, 3);
  assert.equal(out.bytes, 305);
  assert.equal(out.stopped, null);
  assert.deepEqual(out.saved.done, ["r1@7"]);
  assert.deepEqual(out.saved.chunks, { [id(1)]: 5, [id(2)]: 100, [id(3)]: 200 });
});

test("seedPass: skips reported releases and done marks without asking for state; does not mutate saved", async () => {
  const states = { r1: state({ tracks: [track(id(1))] }), r2: state({ tracks: [track(id(2))] }), r3: state({ tracks: [track(id(3))] }) };
  const n = net({ states });
  const saved = { done: ["r2@1"], chunks: {} };
  const out = await seedPass({ releases: [rel("r1"), rel("r2"), rel("r3")], reported: new Set(["r1"]), saved, limits, ...n });
  assert.deepEqual(n.calls.state, ["r3"]);
  assert.deepEqual(n.calls.chunk, [id(3)]);
  assert.deepEqual(out.saved.done.sort(), ["r2@1", "r3@1"]);
  assert.deepEqual(saved, { done: ["r2@1"], chunks: {} });
});

test("seedPass: perPass counts releases whose state was requested, done and reported are free", async () => {
  const states = Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`r${i}`, state({ tracks: [track(id(i))] })]));
  const n = net({ states });
  const out = await seedPass({
    releases: [1, 2, 3, 4, 5].map((i) => rel(`r${i}`)),
    reported: new Set(["r1"]),
    saved: { done: ["r2@1"], chunks: {} },
    limits: { perPass: 2, maxBytes: 1e9 },
    ...n,
  });
  assert.deepEqual(n.calls.state, ["r3", "r4"]);
  assert.deepEqual(out.saved.done.sort(), ["r2@1", "r3@1", "r4@1"]);
});

test("seedPass: an unreadable release is skipped, not done, and still uses a perPass slot", async () => {
  const n = net({ states: { r2: state({ tracks: [track(id(2))] }) } }); // r1 missing: getState throws
  const out = await seedPass({ releases: [rel("r1"), rel("r2")], limits: { perPass: 1, maxBytes: 1e9 }, ...n });
  assert.deepEqual(n.calls.state, ["r1"]);
  assert.deepEqual(out.saved.done, []);
  const again = await seedPass({ releases: [rel("r1"), rel("r2")], limits, ...n });
  assert.deepEqual(again.saved.done, ["r2@1"]); // r1 skipped again, r2 reached
});

test("seedPass: a release with no chunk ids (tombstone, garbage) is done without fetching", async () => {
  const n = net({ states: { r1: state({ deleted: true }), r2: "garbage" } });
  const out = await seedPass({ releases: [rel("r1"), rel("r2")], limits, ...n });
  assert.deepEqual(n.calls.chunk, []);
  assert.deepEqual(out.saved.done, ["r1@1", "r2@1"]);
});

test("seedPass: ceiling stops cleanly, keeps what was fetched, release not done, may overshoot by one chunk", async () => {
  const n = net({ states: { r1: state({ tracks: [track(id(1), id(2), id(3))] }), r2: state({ tracks: [track(id(4))] }) }, sizes: { [id(1)]: 60, [id(2)]: 60, [id(3)]: 60, [id(4)]: 60 } });
  const out = await seedPass({ releases: [rel("r1"), rel("r2")], limits: { perPass: 10, maxBytes: 100 }, ...n });
  assert.equal(out.stopped, "ceiling");
  assert.deepEqual(n.calls.chunk, [id(1), id(2)]); // 60 < 100 fetch, 120 >= 100 stop: overshoot by one
  assert.deepEqual(n.calls.state, ["r1"]); // r2 never asked
  assert.deepEqual(out.saved.done, []);
  assert.deepEqual(out.saved.chunks, { [id(1)]: 60, [id(2)]: 60 });
  assert.equal(out.fetched, 2);
  assert.equal(out.bytes, 120);
});

test("seedPass: ceiling already reached fetches nothing; held bytes from earlier passes count", async () => {
  const n = net({ states: { r1: state({ tracks: [track(id(1))] }) } });
  const out = await seedPass({ releases: [rel("r1")], saved: { done: [], chunks: { [id(9)]: 500 } }, limits: { perPass: 10, maxBytes: 500 }, ...n });
  assert.equal(out.stopped, "ceiling");
  assert.deepEqual(n.calls.chunk, []);
  assert.deepEqual(out.saved.chunks, { [id(9)]: 500 });
  assert.deepEqual(out.saved.done, []);
});

test("seedPass: a release whose chunks are all held at the ceiling still completes (nothing to fetch)", async () => {
  const n = net({ states: { r1: state({ tracks: [track(id(1))] }) } });
  const out = await seedPass({ releases: [rel("r1")], saved: { done: [], chunks: { [id(1)]: 500 } }, limits: { perPass: 10, maxBytes: 100 }, ...n });
  assert.equal(out.stopped, null);
  assert.deepEqual(out.saved.done, ["r1@1"]);
});

test("seedPass: a failing chunk leaves the release undone, other chunks still tried, retry fetches only the missing one", async () => {
  const states = { r1: state({ cover: { addr: id(1) }, tracks: [track(id(2), id(3))] }) };
  const fail = new Set([id(2)]);
  const n = net({ states, fail });
  const first = await seedPass({ releases: [rel("r1")], limits, ...n });
  assert.deepEqual(n.calls.chunk, [id(1), id(2), id(3)]);
  assert.deepEqual(first.saved.done, []);
  assert.deepEqual(Object.keys(first.saved.chunks).sort(), [id(1), id(3)].sort());
  assert.equal(first.fetched, 2);
  fail.clear();
  n.calls.chunk.length = 0;
  const second = await seedPass({ releases: [rel("r1")], saved: first.saved, limits, ...n });
  assert.deepEqual(n.calls.chunk, [id(2)]);
  assert.deepEqual(second.saved.done, ["r1@1"]);
  assert.equal(second.fetched, 1);
});

test("seedPass: a chunk shared by two releases is fetched and counted once", async () => {
  const n = net({ states: { r1: state({ cover: { addr: id(1) }, tracks: [track(id(2))] }), r2: state({ cover: { addr: id(1) }, tracks: [track(id(3))] }) }, sizes: { [id(1)]: 7, [id(2)]: 100, [id(3)]: 200 } });
  const out = await seedPass({ releases: [rel("r1"), rel("r2")], limits, ...n });
  assert.deepEqual(n.calls.chunk, [id(1), id(2), id(3)]);
  assert.equal(out.fetched, 3);
  assert.equal(out.bytes, 307);
  assert.deepEqual(out.saved.done, ["r1@1", "r2@1"]);
});

test("seedPass: an edited release (new ts) is seeded again but fetches only its new chunks", async () => {
  const v1 = net({ states: { r1: state({ tracks: [track(id(1), id(2))] }) } });
  const first = await seedPass({ releases: [rel("r1", 1)], limits, ...v1 });
  assert.deepEqual(first.saved.done, ["r1@1"]);
  const v2 = net({ states: { r1: state({ tracks: [track(id(1), id(2), id(3))] }) } });
  const second = await seedPass({ releases: [rel("r1", 2)], saved: first.saved, limits, ...v2 });
  assert.deepEqual(v2.calls.chunk, [id(3)]);
  assert.deepEqual(second.saved.done.sort(), ["r1@1", "r1@2"]);
});

test("seedPass: same version is not seeded twice", async () => {
  const n = net({ states: { r1: state({ tracks: [track(id(1))] }) } });
  const first = await seedPass({ releases: [rel("r1")], limits, ...n });
  n.calls.state.length = 0;
  n.calls.chunk.length = 0;
  const second = await seedPass({ releases: [rel("r1")], saved: first.saved, limits, ...n });
  assert.deepEqual(n.calls.state, []);
  assert.deepEqual(n.calls.chunk, []);
  assert.equal(second.fetched, 0);
});

test("id helper yields valid base58 (guards the fixtures)", () => {
  for (const n of [1, 99999]) assert.ok([...id(n)].every((c) => B58.includes(c)));
});
