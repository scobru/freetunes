// Run with: node --test src/migrate.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { blake3 } from "@noble/hashes/blake3.js";
import {
  deriveInstanceId,
  isCanonicalInstanceId,
  isLocalNodeOrigin,
  planDirectoryMigration,
  planLabelsMigration,
  planReportsMigration,
  type CertLike,
  type CurrentDirState,
  type CurrentLabelsState,
  type CurrentReportsState,
  type LegacyDirEntry,
  type LegacyLabelClaim,
  type LegacyReport,
} from "./migrate.ts";
import { toBase58 } from "./whoiam.ts";

const OWNER_A = "aa".repeat(32);
const OWNER_B = "bb".repeat(32);
const SALT = "11".repeat(16);
const APP_HEX = Array.from(new TextEncoder().encode("/v1/contract/web/App1/"))
  .map((b) => b.toString(16).padStart(2, "0"))
  .join("");
const PARAMS_A = OWNER_A + SALT + APP_HEX;
const PARAMS_B = OWNER_B + SALT + APP_HEX;
const CODE_HASH = blake3(new TextEncoder().encode("test-contract-code"));
const OTHER_HASH = blake3(new TextEncoder().encode("other-contract-code"));
const CERT_LOCAL: CertLike = { base: "http://127.0.0.1:7509/v1/contract/web/App1/", challenge: "wd1.00.11", ts: 1000, sig: "00" };
const CERT_PUBLIC: CertLike = { base: "https://public.example.com/v1/contract/web/App1/", challenge: "wd1.00.11", ts: 1000, sig: "00" };
const NOW = 1_750_000_000_000;

function makeEntry(params: string, title: string, ts: number, cert = CERT_LOCAL): LegacyDirEntry {
  return { params, title, artist: "Artist", cover: "", removed: false, ts, nonce: 0, sig: "00", cert };
}

function makeClaim(name: string, collection: string, params: string, ts: number, cert = CERT_LOCAL): LegacyLabelClaim {
  return { name, collection, params, avatar: "", removed: false, ts, nonce: 0, sig: "00", cert };
}

function makeReport(target: string, a: string, ts: number, overrides: Partial<LegacyReport> = {}): LegacyReport {
  return { target, track: 0, kind: "copyright", note: "note", contact: "", ts, a, proof: "00", ...overrides };
}

test("isLocalNodeOrigin mirrors contract origin allowlist", () => {
  for (const ok of [
    "http://127.0.0.1:7509/v1/contract/web/App/",
    "http://localhost:7509/v1/contract/web/App/",
    "http://node.localhost:7509/v1/contract/web/App/",
    "http://mybox.local:7509/v1/contract/web/App/",
    "http://192.168.1.42:7509/v1/contract/web/App/",
    "http://10.0.0.5:7509/v1/contract/web/App/",
    "http://172.16.0.1:7509/v1/contract/web/App/",
    "http://169.254.1.2:7509/v1/contract/web/App/",
    "http://100.64.0.1:7509/v1/contract/web/App/",
    "http://[::1]:7509/v1/contract/web/App/",
    "http://[fd00::1]:7509/v1/contract/web/App/",
    "http://[fe80::1]:7509/v1/contract/web/App/",
  ]) {
    assert.equal(isLocalNodeOrigin(ok), true, `expected local: ${ok}`);
  }

  for (const bad of [
    "https://public.example/v1/contract/web/App/",
    "http://user@127.0.0.1:7509/v1/contract/web/App/",
    "http://127.0.0.1:7509/v1/contract/web/App/?x=1",
    "http://127.0.0.1:7509/v1/contract/web/App/#frag",
    "http://172.32.0.1:7509/v1/contract/web/App/",
    "http://100.128.0.1:7509/v1/contract/web/App/",
    "http://192.168.01.1:7509/v1/contract/web/App/",
    "http://bad..localhost:7509/v1/contract/web/App/",
    "ftp://127.0.0.1:7509/v1/contract/web/App/",
  ]) {
    assert.equal(isLocalNodeOrigin(bad), false, `expected rejected: ${bad}`);
  }
});

test("deriveInstanceId and isCanonicalInstanceId match contract encoding", () => {
  const id = deriveInstanceId(CODE_HASH, PARAMS_A);
  assert.ok(id);
  const raw = new Uint8Array(CODE_HASH.length + PARAMS_A.length / 2);
  raw.set(CODE_HASH, 0);
  for (let i = 0; i < PARAMS_A.length / 2; i++) raw[CODE_HASH.length + i] = parseInt(PARAMS_A.slice(i * 2, i * 2 + 2), 16);
  assert.equal(id, toBase58(blake3(raw)));
  assert.equal(deriveInstanceId(CODE_HASH, PARAMS_A.toUpperCase()), null);
  assert.equal(deriveInstanceId(CODE_HASH, "aa".repeat(47)), null);

  assert.equal(isCanonicalInstanceId("HSd7J53cUMHhakraWyMhWgdPQo3wNhYb6Z4UNx67Bpw"), true);
  assert.equal(isCanonicalInstanceId(id), true);
  assert.equal(isCanonicalInstanceId("shortId"), false);
  assert.equal(isCanonicalInstanceId("0" + "1".repeat(43)), false);
});

test("planDirectoryMigration classifies eligible, existing, blocked, mismatched, and non-local entries", () => {
  const idNew = deriveInstanceId(CODE_HASH, PARAMS_A)!;
  const idOld = deriveInstanceId(CODE_HASH, PARAMS_B)!;
  const idAlready = deriveInstanceId(CODE_HASH, OWNER_A + "22".repeat(16) + APP_HEX)!;
  const idBlocked = deriveInstanceId(CODE_HASH, OWNER_B + "22".repeat(16) + APP_HEX)!;
  const idMismatch = deriveInstanceId(OTHER_HASH, PARAMS_A)!;
  const idPublicCert = deriveInstanceId(CODE_HASH, OWNER_A + "33".repeat(16) + APP_HEX)!;

  const current: CurrentDirState = {
    entries: { [idAlready]: makeEntry(OWNER_A + "22".repeat(16) + APP_HEX, "Already", NOW - 10) },
    blocked: { ts: 1, list: [], owners: [] },
  };
  const plan = planDirectoryMigration(
    {
      entries: {
        [idOld]: makeEntry(PARAMS_B, "Older", NOW - 500),
        [idNew]: makeEntry(PARAMS_A, "Newer", NOW - 100),
        [idAlready]: makeEntry(OWNER_A + "22".repeat(16) + APP_HEX, "Already", NOW - 10),
        [idBlocked]: makeEntry(OWNER_B + "22".repeat(16) + APP_HEX, "Blocked", NOW - 20),
        [idMismatch]: makeEntry(PARAMS_A, "Mismatch", NOW - 30),
        [idPublicCert]: makeEntry(OWNER_A + "33".repeat(16) + APP_HEX, "Public", NOW - 40, CERT_PUBLIC),
      },
      blocked: { list: [idBlocked] },
    },
    current,
    CODE_HASH,
    NOW,
  );

  assert.deepEqual(plan.missingBlocked, [idBlocked]);
  assert.deepEqual(plan.eligible.map((x) => x.id), [idNew, idOld]);
  assert.equal(plan.alreadyPresent, 1);
  assert.equal(plan.skipped.length, 3);
  assert.match(plan.skipped.find((s) => s.id === idBlocked)!.reason, /blocked/);
  assert.match(plan.skipped.find((s) => s.id === idMismatch)!.reason, /code hash mismatch/);
  assert.match(plan.skipped.find((s) => s.id === idPublicCert)!.reason, /non-local/);
});

test("planLabelsMigration checks pins, bans, existing claims, and collection code hash", () => {
  const colOk = deriveInstanceId(CODE_HASH, PARAMS_A)!;
  const colOld = deriveInstanceId(OTHER_HASH, PARAMS_A)!;
  const colB = deriveInstanceId(CODE_HASH, PARAMS_B)!;

  const current: CurrentLabelsState = {
    names: { existing: makeClaim("Existing", colOk, PARAMS_A, NOW - 10) },
    pins: { ts: 1, map: { pinned: OWNER_B }, banned: [OWNER_B] },
  };
  const plan = planLabelsMigration(
    {
      names: {
        "blue note": makeClaim("Blue Note", colOk, PARAMS_A, NOW - 50),
        existing: makeClaim("Existing", colOk, PARAMS_A, NOW - 10),
        pinned: makeClaim("Pinned", colOk, PARAMS_A, NOW - 20),
        squat: makeClaim("Squat", colB, PARAMS_B, NOW - 30),
        "old col": makeClaim("Old Col", colOld, PARAMS_A, NOW - 40),
      },
    },
    current,
    CODE_HASH,
    NOW,
  );

  assert.deepEqual(plan.eligible.map((x) => x.key), ["blue note"]);
  assert.equal(plan.alreadyPresent, 1);
  assert.equal(plan.skipped.length, 3);
  assert.match(plan.skipped.find((s) => s.id === "pinned")!.reason, /pinned/);
  assert.match(plan.skipped.find((s) => s.id === "squat")!.reason, /banned/);
  assert.match(plan.skipped.find((s) => s.id === "old col")!.reason, /code hash mismatch/);
});

test("planReportsMigration validates canonical targets, moderation, and duplicates", () => {
  const targetOk = "HSd7J53cUMHhakraWyMhWgdPQo3wNhYb6Z4UNx67Bpw";
  const targetDismissed = "En6oidnccuGfo4CThjJ3BY2qRF7tyW9AGGxx1zzp6Nwj";
  const rOk = makeReport(targetOk, OWNER_A, NOW - 100);
  const rDup = makeReport(targetOk, OWNER_B, NOW - 200);
  const rDis = makeReport(targetDismissed, OWNER_A, NOW - 50);
  const rBadTarget = makeReport("not-a-32-byte-id", OWNER_A, NOW - 50);

  const current: CurrentReportsState = {
    reports: { [`${targetOk}:0:${OWNER_B}`]: rDup },
    moderation: { ts: 1, dismissed_keys: [], dismissed_targets: [targetDismissed], banned_identities: [] },
  };
  const plan = planReportsMigration(
    {
      reports: {
        [`${targetOk}:0:${OWNER_A}`]: rOk,
        [`${targetOk}:0:${OWNER_B}`]: rDup,
        [`${targetDismissed}:0:${OWNER_A}`]: rDis,
        [`not-a-32-byte-id:0:${OWNER_A}`]: rBadTarget,
      },
    },
    current,
    NOW,
  );

  assert.deepEqual(plan.eligible.map((x) => x.key), [`${targetOk}:0:${OWNER_A}`]);
  assert.equal(plan.alreadyPresent, 1);
  assert.equal(plan.skipped.length, 2);
  assert.match(plan.skipped.find((s) => s.id.startsWith(targetDismissed))!.reason, /dismissed/);
  assert.match(plan.skipped.find((s) => s.id.startsWith("not-a-32-byte-id"))!.reason, /non-canonical/);
});
