import { test } from "node:test";
import assert from "node:assert/strict";
import * as ed from "@noble/ed25519";
import { norm, liveReleases, trackTitles, mbUrl, mbMatch, reportOf, reportDelta } from "./freetunes.js";
import { checkProof, reportPurpose } from "../../ui/src/ante.ts";

test("norm ignores case, accents, brackets and punctuation", () => assert.equal(norm("Señorita (Remastered 2019)!"), "senorita"));

test("liveReleases drops removed and blocked ones, newest first", () => {
  const e = (ts, extra = {}) => ({ title: "t", artist: "a", ts, ...extra });
  const dir = { entries: { a: e(1), b: e(3), c: e(2, { removed: true }), d: e(4) }, blocked: { list: ["d"] } };
  assert.deepEqual(liveReleases(dir).map((r) => r.instance), ["b", "a"]);
});

test("trackTitles reads the signed meta, and nothing from a tombstone or garbage", () => {
  const st = (m) => JSON.stringify({ meta_json: JSON.stringify(m) });
  assert.deepEqual(trackTitles(st({ artist: "X", tracks: [{ title: "One" }, { title: " " }, { title: "Two" }] })).tracks, [{ i: 0, title: "One" }, { i: 2, title: "Two" }]);
  assert.deepEqual(trackTitles(st({ deleted: true, tracks: [{ title: "One" }] })).tracks, []);
  assert.deepEqual(trackTitles("nope").tracks, []);
});

test("mbMatch needs the same title and artist and a high score", () => {
  const rec = (o) => ({ id: "m1", score: 100, title: "Yesterday", "artist-credit": [{ name: "The Beatles" }], ...o });
  assert.equal(mbMatch({ recordings: [rec()] }, "the beatles", "Yesterday (Remastered)")?.mbid, "m1");
  assert.equal(mbMatch({ recordings: [rec({ score: 60 })] }, "The Beatles", "Yesterday"), null);
  assert.equal(mbMatch({ recordings: [rec()] }, "Someone Else", "Yesterday"), null);
  assert.equal(mbMatch({ recordings: [rec({ title: "Yesterday Once More" })] }, "The Beatles", "Yesterday"), null);
  assert.equal(mbMatch({}, "a", "b"), null);
  assert.match(mbUrl('A"B', "T"), /^https:\/\/musicbrainz\.org\/ws\/2\/recording\?/);
});

test("reportOf fits the reports contract: one line, at most 300 characters", () => {
  const target = "GL5Rs6zFJYwe1x2PVPpJ4JWQ7bzEoPjFHB89hh3QxfZD";
  const r = reportOf(target, 2, { mbid: "m", title: "x\ny".repeat(200), artist: "a" }, 5);
  assert.ok(r.note.length <= 300 && !/\p{Cc}/u.test(r.note));
  assert.deepEqual([r.track, r.kind, r.contact, r.target], [2, "copyright", "", target]);
});

test("reportDelta files one report per identity with a proof the site (and so the contract) accepts", async () => {
  const target = "GL5Rs6zFJYwe1x2PVPpJ4JWQ7bzEoPjFHB89hh3QxfZD";
  const sk = ed.utils.randomPrivateKey(), report = reportOf(target, 0, { mbid: "m", title: "T", artist: "A" }, 1700000000000);
  const d = await reportDelta(sk, report);
  const a = Buffer.from(await ed.getPublicKeyAsync(sk)).toString("hex");
  const r = d.reports[`${target}:0:${a}`];
  assert.equal(r.a, a);
  assert.equal(r.note, report.note);
  await checkProof(Buffer.from(r.proof, "hex"), reportPurpose(report)); // throws on wrong purpose, too little work or a bad signature
});
