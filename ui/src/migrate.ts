// Pure migration planner for copying data from the legacy FreeTunes global contracts
// (directory, labels, reports) into the hardened contracts introduced in FT-02/03/04.
// No browser or Freenet imports so `node --test src/migrate.test.ts` can verify it directly.
import { blake3 } from "@noble/hashes/blake3.js";
import { toBase58 } from "./whoiam.ts";

export const LEGACY_DIRECTORY_ID = "EUaPiZR7q2yEbsi18Za8yUudza65G85HkVaQVBHQiRyr";
export const LEGACY_LABELS_ID = "DRhFZghpcYUwtdTwXf4Gp8xZUFkofmXZEy2aZNMt7gss";
export const LEGACY_REPORTS_ID = "5LW4BkZeeiGqiBkDXtecVG1FGvGLCKBaPMp6gmnXF98v";

export const MAX_TS = 4_102_444_800_000;
export const MAX_SKEW_MS = 10 * 60 * 1000;

const MAX_TITLE = 120;
const MAX_ARTIST = 80;
const MAX_LABEL_NAME = 80;
const MAX_TRACK = 50;
const WHOLE_RELEASE = 255;
const MAX_NOTE = 300;
const MAX_CONTACT = 100;
const REPORT_KINDS = new Set(["copyright", "illegal", "other"]);

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map<string, number>([...B58].map((ch, i) => [ch, i]));
const CC_RE = /[\p{Cc}]/u;
const ID_RE = /^[A-Za-z0-9]{1,64}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX_LOWER_RE = /^[0-9a-f]+$/;
const DIGITS_RE = /^[0-9]+$/;

export interface CertLike {
  base: string;
  challenge: string;
  ts: number;
  sig: string;
}

export interface LegacyDirEntry {
  params: string;
  title: string;
  artist: string;
  cover?: string;
  removed?: boolean;
  ts: number;
  nonce: number;
  sig: string;
  cert: CertLike;
}

export interface LegacyDirState {
  entries?: Record<string, LegacyDirEntry>;
  blocked?: { ts?: number; list?: string[]; owners?: string[] };
}

export interface CurrentDirState {
  entries: Record<string, LegacyDirEntry>;
  blocked: { ts: number; list: string[]; owners?: string[] };
}

export interface LegacyLabelClaim {
  name: string;
  collection: string;
  params: string;
  avatar?: string;
  removed?: boolean;
  ts: number;
  nonce: number;
  sig: string;
  cert: CertLike;
}

export interface LegacyLabelsState {
  names?: Record<string, LegacyLabelClaim>;
  pins?: { ts?: number; map?: Record<string, string>; banned?: string[] };
}

export interface CurrentLabelsState {
  names: Record<string, LegacyLabelClaim>;
  pins: { ts: number; map: Record<string, string>; banned: string[] };
}

export interface LegacyReport {
  target: string;
  track: number;
  kind: string;
  note: string;
  contact: string;
  ts: number;
  a: string;
  proof: string;
}

export interface LegacyReportsState {
  reports?: Record<string, LegacyReport>;
}

export interface CurrentReportsState {
  reports: Record<string, LegacyReport>;
  moderation?: {
    ts: number;
    dismissed_keys: string[];
    dismissed_targets: string[];
    banned_identities: string[];
  };
}

export interface SkippedItem {
  id: string;
  label: string;
  params?: string;
  reason: string;
}

export interface DirMigrationPlan {
  missingBlocked: string[];
  eligible: { id: string; entry: LegacyDirEntry }[];
  alreadyPresent: number;
  skipped: SkippedItem[];
}

export interface LabelsMigrationPlan {
  eligible: { key: string; claim: LegacyLabelClaim }[];
  alreadyPresent: number;
  skipped: SkippedItem[];
}

export interface ReportsMigrationPlan {
  eligible: { key: string; report: LegacyReport }[];
  alreadyPresent: number;
  skipped: SkippedItem[];
}

export function hexToBytesStrict(h: string): Uint8Array | null {
  if (!h || h.length % 2 !== 0 || !HEX_LOWER_RE.test(h)) return null;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function deriveInstanceId(codeHash: Uint8Array, paramsHex: string): string | null {
  const raw = hexToBytesStrict(paramsHex);
  if (!raw || raw.length < 48 || codeHash.length !== 32) return null;
  const buf = new Uint8Array(codeHash.length + raw.length);
  buf.set(codeHash, 0);
  buf.set(raw, codeHash.length);
  return toBase58(blake3(buf));
}

function decodeBase58(s: string): Uint8Array | null {
  if (!s) return null;
  const bytes: number[] = [];
  for (const ch of s) {
    const val = B58_MAP.get(ch);
    if (val === undefined) return null;
    let carry = val;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leadingZeros = 0;
  for (const ch of s) {
    if (ch !== "1") break;
    leadingZeros++;
  }
  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[leadingZeros + i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

export function isCanonicalInstanceId(s: string): boolean {
  const decoded = decodeBase58(s);
  return !!decoded && decoded.length === 32 && toBase58(decoded) === s;
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!p || !DIGITS_RE.test(p) || (p.length > 1 && p.startsWith("0"))) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIpv6(host: string): number[] | null {
  if (!host || !host.includes(":")) return null;
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parseGroup = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = parseGroup(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroup(halves[1]);
  if (!right || left.length + right.length >= 8) return null;
  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

/** Exact mirror of `is_local_node_origin` in directory/src/lib.rs and labels/src/lib.rs. */
export function isLocalNodeOrigin(base: string): boolean {
  let rest: string;
  if (base.startsWith("http://")) rest = base.slice("http://".length);
  else if (base.startsWith("https://")) rest = base.slice("https://".length);
  else return false;

  if (rest.includes("?") || rest.includes("#")) return false;
  const slash = rest.indexOf("/");
  if (slash < 0) return false;
  const authority = rest.slice(0, slash);
  if (!authority || authority.includes("@")) return false;

  let host: string;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) return false;
    const trailing = authority.slice(end + 1);
    if (trailing && !(trailing.startsWith(":") && trailing.length > 1 && DIGITS_RE.test(trailing.slice(1)))) {
      return false;
    }
    host = authority.slice(1, end);
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon >= 0) {
      const port = authority.slice(colon + 1);
      if (!port || !DIGITS_RE.test(port)) return false;
      host = authority.slice(0, colon);
    } else {
      host = authority;
    }
  }

  const hostLc = host.toLowerCase();
  if (
    hostLc === "localhost" ||
    (hostLc.endsWith(".localhost") && hostLc.length > ".localhost".length && !hostLc.includes("..")) ||
    (hostLc.endsWith(".local") && hostLc.length > ".local".length && !hostLc.includes(".."))
  ) {
    return true;
  }

  const v4 = parseIpv4(hostLc);
  if (v4) {
    const [a, b] = v4;
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  const v6 = parseIpv6(hostLc);
  if (v6) {
    const isLoopback = v6.slice(0, 7).every((x) => x === 0) && v6[7] === 1;
    const seg0 = v6[0];
    return isLoopback || (seg0 & 0xfe00) === 0xfc00 || (seg0 & 0xffc0) === 0xfe80;
  }

  return false;
}

export const normLabel = (name: string): string => name.trim().split(/\s+/).join(" ").toLowerCase();
export const hasControlChar = (s: string): boolean => CC_RE.test(s);

const isId = (s: string) => ID_RE.test(s);
const isHexPubkey = (s: string) => HEX64_RE.test(s);
const ownerOfParams = (params: string) => params.slice(0, 64);
const codePointLen = (s: string) => [...s].length;
const isValidTs = (ts: number, limit: number) => Number.isFinite(ts) && ts > 0 && ts <= MAX_TS && ts <= limit;

export function planDirectoryMigration(
  legacy: LegacyDirState | null,
  current: CurrentDirState,
  releaseCodeHash: Uint8Array,
  nowMs = Date.now(),
): DirMigrationPlan {
  if (!legacy) {
    return { missingBlocked: [], eligible: [], alreadyPresent: 0, skipped: [] };
  }
  const currentBlocked = new Set((current.blocked.list ?? []).map((id) => id.trim()).filter(Boolean));
  const missingSet = new Set<string>();
  for (const rawId of legacy.blocked?.list ?? []) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (id && isId(id) && !currentBlocked.has(id)) missingSet.add(id);
  }
  const missingBlocked = [...missingSet];
  const effectiveBlocked = new Set([...currentBlocked, ...missingBlocked]);
  const effectiveOwners = new Set((current.blocked.owners ?? []).map((o) => o.toLowerCase()));
  const limit = nowMs + MAX_SKEW_MS;

  const eligible: { id: string; entry: LegacyDirEntry }[] = [];
  const skipped: SkippedItem[] = [];
  let alreadyPresent = 0;

  for (const [id, entry] of Object.entries(legacy.entries ?? {})) {
    const label = `${entry?.title || "Untitled"} — ${entry?.artist || "Unknown artist"}`;
    if (!entry || typeof entry !== "object") {
      skipped.push({ id, label: id, reason: "malformed entry" });
      continue;
    }
    const params = typeof entry.params === "string" ? entry.params : "";
    const owner = ownerOfParams(params).toLowerCase();
    if (effectiveBlocked.has(id) || (owner && effectiveOwners.has(owner))) {
      skipped.push({ id, label, params, reason: "blocked" });
      continue;
    }
    const existing = current.entries[id];
    if (existing) {
      if (existing.ts >= entry.ts) {
        alreadyPresent++;
        continue;
      }
      if (ownerOfParams(existing.params) !== ownerOfParams(params)) {
        skipped.push({ id, label, params, reason: "different owner already holds this id" });
        continue;
      }
    }
    if (!isId(id)) {
      skipped.push({ id, label, params, reason: "invalid instance id" });
      continue;
    }
    if (!isValidTs(entry.ts, limit)) {
      skipped.push({ id, label, params, reason: "timestamp out of allowed bounds" });
      continue;
    }
    const titleLen = codePointLen(entry.title ?? "");
    if (titleLen === 0 || titleLen > MAX_TITLE || hasControlChar(entry.title ?? "")) {
      skipped.push({ id, label, params, reason: "invalid title" });
      continue;
    }
    const artistLen = codePointLen(entry.artist ?? "");
    if (artistLen === 0 || artistLen > MAX_ARTIST || hasControlChar(entry.artist ?? "")) {
      skipped.push({ id, label, params, reason: "invalid artist" });
      continue;
    }
    const cover = entry.cover ?? "";
    if (cover && !isId(cover)) {
      skipped.push({ id, label, params, reason: "invalid cover id" });
      continue;
    }
    const derived = deriveInstanceId(releaseCodeHash, params);
    if (!derived) {
      skipped.push({ id, label, params, reason: "invalid release params" });
      continue;
    }
    if (derived !== id) {
      skipped.push({ id, label, params, reason: "older release contract (code hash mismatch)" });
      continue;
    }
    if (!isLocalNodeOrigin(entry.cert?.base ?? "")) {
      skipped.push({ id, label, params, reason: "non-local certificate origin" });
      continue;
    }
    eligible.push({ id, entry });
  }

  eligible.sort((a, b) => b.entry.ts - a.entry.ts);
  return { missingBlocked, eligible, alreadyPresent, skipped };
}

export function planLabelsMigration(
  legacy: LegacyLabelsState | null,
  current: CurrentLabelsState,
  collectionCodeHash: Uint8Array,
  nowMs = Date.now(),
): LabelsMigrationPlan {
  if (!legacy) {
    return { eligible: [], alreadyPresent: 0, skipped: [] };
  }
  const banned = new Set((current.pins.banned ?? []).map((b) => b.toLowerCase()));
  const pinsMap = current.pins.map ?? {};
  const limit = nowMs + MAX_SKEW_MS;

  const eligible: { key: string; claim: LegacyLabelClaim }[] = [];
  const skipped: SkippedItem[] = [];
  let alreadyPresent = 0;

  for (const [key, claim] of Object.entries(legacy.names ?? {})) {
    const label = claim?.name || key;
    if (!claim || typeof claim !== "object") {
      skipped.push({ id: key, label, reason: "malformed claim" });
      continue;
    }
    const params = typeof claim.params === "string" ? claim.params : "";
    const owner = ownerOfParams(params);
    if (banned.has(owner.toLowerCase())) {
      skipped.push({ id: key, label, reason: "owner is banned" });
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(pinsMap, key) && pinsMap[key] !== owner) {
      skipped.push({ id: key, label, reason: pinsMap[key] ? "pinned to another owner" : "reserved by admin" });
      continue;
    }
    const existing = current.names[key];
    if (existing) {
      if (existing.ts >= claim.ts) {
        alreadyPresent++;
        continue;
      }
      if (!existing.removed && ownerOfParams(existing.params) !== owner) {
        skipped.push({ id: key, label, reason: "label already claimed by another owner" });
        continue;
      }
    }
    if (!isValidTs(claim.ts, limit)) {
      skipped.push({ id: key, label, reason: "timestamp out of allowed bounds" });
      continue;
    }
    const nameLen = codePointLen(claim.name ?? "");
    if (
      nameLen === 0 ||
      nameLen > MAX_LABEL_NAME ||
      hasControlChar(claim.name ?? "") ||
      claim.name.trim() !== claim.name ||
      normLabel(claim.name) !== key
    ) {
      skipped.push({ id: key, label, reason: "invalid label name" });
      continue;
    }
    const avatar = claim.avatar ?? "";
    if (!isId(claim.collection ?? "") || (avatar && !isId(avatar))) {
      skipped.push({ id: key, label, reason: "invalid collection or avatar address" });
      continue;
    }
    const derived = deriveInstanceId(collectionCodeHash, params);
    if (!derived) {
      skipped.push({ id: key, label, reason: "invalid collection params" });
      continue;
    }
    if (derived !== claim.collection) {
      skipped.push({ id: key, label, reason: "older collection contract (code hash mismatch)" });
      continue;
    }
    if (!isLocalNodeOrigin(claim.cert?.base ?? "")) {
      skipped.push({ id: key, label, reason: "non-local certificate origin" });
      continue;
    }
    eligible.push({ key, claim });
  }

  eligible.sort((a, b) => b.claim.ts - a.claim.ts);
  return { eligible, alreadyPresent, skipped };
}

export function planReportsMigration(
  legacy: LegacyReportsState | null,
  current: CurrentReportsState,
  nowMs = Date.now(),
): ReportsMigrationPlan {
  if (!legacy) {
    return { eligible: [], alreadyPresent: 0, skipped: [] };
  }
  const mod = current.moderation;
  const dismissedKeys = new Set(mod?.dismissed_keys ?? []);
  const dismissedTargets = new Set(mod?.dismissed_targets ?? []);
  const bannedIds = new Set((mod?.banned_identities ?? []).map((b) => b.toLowerCase()));
  const limit = nowMs + MAX_SKEW_MS;

  const eligible: { key: string; report: LegacyReport }[] = [];
  const skipped: SkippedItem[] = [];
  let alreadyPresent = 0;

  for (const [key, r] of Object.entries(legacy.reports ?? {})) {
    const label = r ? `${r.kind} on ${r.target}` : key;
    if (!r || typeof r !== "object") {
      skipped.push({ id: key, label, reason: "malformed report" });
      continue;
    }
    if (
      dismissedKeys.has(key) ||
      dismissedTargets.has(r.target) ||
      bannedIds.has((r.a ?? "").toLowerCase())
    ) {
      skipped.push({ id: key, label, reason: "dismissed or reporter banned" });
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(current.reports, key)) {
      alreadyPresent++;
      continue;
    }
    if (!isCanonicalInstanceId(r.target ?? "")) {
      skipped.push({ id: key, label, reason: "non-canonical target instance id" });
      continue;
    }
    if (!isHexPubkey(r.a ?? "")) {
      skipped.push({ id: key, label, reason: "invalid reporter identity key" });
      continue;
    }
    const trackOk =
      Number.isInteger(r.track) && ((r.track >= 0 && r.track < MAX_TRACK) || r.track === WHOLE_RELEASE);
    if (!trackOk) {
      skipped.push({ id: key, label, reason: "invalid track index" });
      continue;
    }
    if (!REPORT_KINDS.has(r.kind)) {
      skipped.push({ id: key, label, reason: "invalid report kind" });
      continue;
    }
    const note = r.note ?? "";
    const contact = r.contact ?? "";
    if (
      codePointLen(note) > MAX_NOTE ||
      hasControlChar(note) ||
      codePointLen(contact) > MAX_CONTACT ||
      hasControlChar(contact)
    ) {
      skipped.push({ id: key, label, reason: "invalid note or contact field" });
      continue;
    }
    if (r.kind === "other" && !note.trim()) {
      skipped.push({ id: key, label, reason: "missing description for 'other' report" });
      continue;
    }
    if (!isValidTs(r.ts, limit)) {
      skipped.push({ id: key, label, reason: "timestamp out of allowed bounds" });
      continue;
    }
    if (key !== `${r.target}:${r.track}:${r.a}`) {
      skipped.push({ id: key, label, reason: "report key does not match content" });
      continue;
    }
    eligible.push({ key, report: r });
  }

  eligible.sort((a, b) => b.report.ts - a.report.ts);
  return { eligible, alreadyPresent, skipped };
}
