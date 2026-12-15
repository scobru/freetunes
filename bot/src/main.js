// FreeTunes bot: next to a Freenet node, looks the tracks of live releases up on MusicBrainz and files a "copyright"
// report for each one that already exists there (FT_CHECK), and fetches the audio and cover chunks of live releases so
// the node holds them (FT_SEED). It only reports and fetches; it hides nothing. Was part of the Radica attester.
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as ed from "@noble/ed25519";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  ContractKey, DeltaUpdate, FreenetWsApi, GetRequest, UpdateData, UpdateDataType, UpdateRequest,
} from "@freenetorg/freenet-stdlib";
import { liveReleases, trackTitles, mbUrl, mbMatch, reportOf, reportDelta } from "./freetunes.js";
import { copyrightTargets, seedPass } from "./ftSeed.js";

const env = process.env;
const NODE_WS = env.FREENET_WS || "ws://127.0.0.1:7509/v1/contract/command";
const DATA = env.DATA_DIR || "./data";
const POLL_MS = Number(env.POLL_MS || 60_000);
// Ids are the contracts' instance ids (ui wasm).
const FT_DIRECTORY = env.FT_DIRECTORY || "EUaPiZR7q2yEbsi18Za8yUudza65G85HkVaQVBHQiRyr";
const FT_REPORTS = env.FT_REPORTS || "5LW4BkZeeiGqiBkDXtecVG1FGvGLCKBaPMp6gmnXF98v";
// MusicBrainz check: off unless FT_CHECK is set.
const FT_CHECK = !!env.FT_CHECK;
const FT_POLL_MS = Number(env.FT_POLL_MS || 30 * 60_000);
const FT_DAILY_REPORTS = Number(env.FT_DAILY_REPORTS || 20);
const FT_DAILY_LOOKUPS = Number(env.FT_DAILY_LOOKUPS || 300);
const MB_USER_AGENT = env.MB_USER_AGENT || "freetunes-bot/1";
// Seeding: off unless FT_SEED is set.
const FT_SEED = !!env.FT_SEED;
const FT_SEED_POLL_MS = Number(env.FT_SEED_POLL_MS || 60 * 60_000);
const FT_SEED_MAX_MB = Number(env.FT_SEED_MAX_MB || 2048);
const FT_SEED_PER_PASS = Number(env.FT_SEED_PER_PASS || 3);
const TIMEOUT_MS = 45_000;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("Freenet request timeout")), TIMEOUT_MS))]);

if (!FT_CHECK && !FT_SEED) throw new Error("nothing to do: set FT_CHECK and/or FT_SEED");

async function loadKey(name) {
  const file = join(DATA, name);
  if (existsSync(file)) return Uint8Array.from(Buffer.from((await readFile(file, "utf8")).trim(), "hex"));
  await mkdir(DATA, { recursive: true });
  const sk = ed.utils.randomPrivateKey();
  await writeFile(file, bytesToHex(sk), { mode: 0o600 });
  return sk;
}

async function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp.${process.pid}`;
  await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await rename(tmp, file);
}

function connect() {
  return withTimeout(new Promise((resolve, reject) => {
    const api = new FreenetWsApi(new URL(NODE_WS), {
      onContractPut() {}, onContractGet() {}, onContractUpdate() {}, onContractUpdateNotification() {},
      onContractNotFound() {}, onDelegateResponse() {},
      onErr: (e) => log("[freenet]", e?.cause ?? e),
      onOpen: () => resolve(api),
      onClose: () => { api.closed = true; reject(new Error("Freenet WebSocket closed")); }, // the loop reconnects, e.g. after a node update
    }, "");
  }));
}

/** A FreeTunes contract's raw state and full key, by instance id (the key needs its code hash to update). */
async function getFt(api, instance) {
  const r = await withTimeout(api.get(new GetRequest(ContractKey.fromInstanceId(instance), false, false)));
  return { key: r.key, text: new TextDecoder().decode(Uint8Array.from(r.state)) };
}

// decided by the ft-seed probe (radica tasks/081): the GET shape that leaves a chunk's state on this node.
const SEED_CODE = false, SEED_SUBSCRIBE = true;
const ftSeedFile = join(DATA, "ft-seed.json");

/** Fetch one chunk contract by instance id (no code hash needed); gives its state size in bytes. */
async function seedChunk(api, id) {
  if (api.closed) throw new Error("Freenet WebSocket closed");
  const r = await withTimeout(api.get(new GetRequest(ContractKey.fromInstanceId(id), SEED_CODE, SEED_SUBSCRIBE)));
  return r.state.length;
}

/** Fetch the audio and cover of live releases (a few per pass), unless a copyright report is open on them. */
async function ftSeedPass(api) {
  const releases = liveReleases(JSON.parse((await getFt(api, FT_DIRECTORY)).text));
  const reported = copyrightTargets((await getFt(api, FT_REPORTS)).text); // a failed read throws: nothing is seeded this pass
  const saved = existsSync(ftSeedFile) ? await readFile(ftSeedFile, "utf8").then(JSON.parse, () => ({})) : {};
  const r = await seedPass({
    releases, reported, saved, limits: { perPass: FT_SEED_PER_PASS, maxBytes: FT_SEED_MAX_MB * 1024 * 1024 },
    getState: async (instance) => (await getFt(api, instance)).text, getChunk: (id) => seedChunk(api, id),
  });
  if (!api.closed) await writeJsonAtomic(ftSeedFile, r.saved);
  const held = Object.values(r.saved.chunks).reduce((s, b) => s + b, 0);
  log(`[ft-seed] ${releases.length} releases, ${r.fetched} chunks fetched (${(r.bytes / 1048576).toFixed(1)} MB), ${r.saved.done.length} releases done, ${(held / 1048576).toFixed(0)}/${FT_SEED_MAX_MB} MB${r.stopped ? ", ceiling reached" : ""}`);
}

const ftFile = join(DATA, "freetunes.json");

/** Look every track of the live releases up on MusicBrainz; file a "copyright" report for each one that exists there.
 *  A track is looked at once per release version (an edit is looked at again). */
async function ftPass(api, antSk) {
  const antPk = bytesToHex(await ed.getPublicKeyAsync(antSk));
  const saved = existsSync(ftFile) ? JSON.parse(await readFile(ftFile, "utf8")) : {};
  const done = new Set(saved.done ?? []);
  const day = new Date().toISOString().slice(0, 10);
  const used = saved.used?.day === day ? saved.used : { day, lookups: 0, reports: 0 };
  const save = () => writeJsonAtomic(ftFile, { done: [...done], used });
  const releases = liveReleases(JSON.parse((await getFt(api, FT_DIRECTORY)).text));
  let reports = null, reported = null, looked = 0, filed = 0;
  for (const rel of releases) {
    if (used.lookups >= FT_DAILY_LOOKUPS || used.reports >= FT_DAILY_REPORTS) break;
    const mark = `${rel.instance}@${rel.ts}`;
    if (done.has(mark)) continue;
    let tracks;
    try {
      ({ tracks } = trackTitles((await getFt(api, rel.instance)).text));
    } catch {
      continue; // not reachable now: looked at again next pass
    }
    let complete = true;
    for (const t of tracks) {
      if (used.lookups >= FT_DAILY_LOOKUPS) { complete = false; break; }
      let hit;
      try {
        used.lookups++, looked++;
        const r = await fetch(mbUrl(rel.artist, t.title), { headers: { "User-Agent": MB_USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
        if (!r.ok) throw new Error(`MusicBrainz ${r.status}`);
        hit = mbMatch(await r.json(), rel.artist, t.title);
      } catch (e) {
        log("[ft] lookup failed:", e.message || e);
        complete = false;
        break; // MusicBrainz down or limiting us: the rest waits for the next pass
      } finally {
        await sleep(1100); // MusicBrainz allows one request per second
      }
      if (!hit) continue;
      if (used.reports >= FT_DAILY_REPORTS) { complete = false; break; }
      reports ??= await getFt(api, FT_REPORTS);
      reported ??= new Set(Object.keys(JSON.parse(reports.text).reports ?? {}));
      const rkey = `${rel.instance}:${t.i}:${antPk}`;
      if (reported.has(rkey)) continue; // one report per release, track and identity
      reported.add(rkey);
      const delta = await reportDelta(antSk, reportOf(rel.instance, t.i, hit, Date.now()));
      await withTimeout(api.update(new UpdateRequest(reports.key, new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(Array.from(new TextEncoder().encode(JSON.stringify(delta))))))));
      used.reports++, filed++;
      log("[ft] reported", rel.instance, `track ${t.i}`, `${hit.artist} - ${hit.title}`, hit.mbid);
    }
    if (complete) done.add(mark);
    await save();
  }
  await save();
  log(`[ft] ${releases.length} releases, ${looked} lookups, ${filed} reported, ${used.lookups}/${FT_DAILY_LOOKUPS} lookups today`);
}

const antSk = FT_CHECK ? await loadKey("ante.key") : null; // its own ante identity: FreeTunes counts one report per identity
if (antSk) log("MusicBrainz check on, reports as ante identity", bytesToHex(await ed.getPublicKeyAsync(antSk)));
if (FT_SEED) log(`seeding on, up to ${FT_SEED_MAX_MB} MB`);
let ftNext = 0, seedNext = 0;
let ftRun = null, seedRun = null; // the pass in flight: a slow one is never started twice, and the two never wait for each other
for (;;) {
  try {
    const api = await connect();
    log("connected to", NODE_WS);
    for (;;) {
      if (api.closed) throw new Error("Freenet WebSocket closed");
      if (antSk && !ftRun && Date.now() >= ftNext) {
        ftNext = Date.now() + FT_POLL_MS;
        ftRun = ftPass(api, antSk).catch((e) => log("[ft] pass failed:", e.message || e)).finally(() => (ftRun = null));
      }
      if (FT_SEED && !seedRun && Date.now() >= seedNext) {
        seedNext = Date.now() + FT_SEED_POLL_MS;
        seedRun = ftSeedPass(api).catch((e) => log("[ft-seed] pass failed:", e.message || e)).finally(() => (seedRun = null));
      }
      await sleep(POLL_MS);
    }
  } catch (e) {
    log("error, retrying in 30s:", e.message || e);
    await sleep(30_000);
  }
}
