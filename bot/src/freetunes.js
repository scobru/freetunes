// FreeTunes check, no network: is a track published in FreeTunes an existing one (MusicBrainz)? If so, the bot files a
// "copyright" report in FreeTunes' reports contract, the queue its moderator sees. It only reports; it hides nothing.
import * as ed from "@noble/ed25519";
import { bytesToHex } from "@noble/hashes/utils.js";
import { REPORT_BITS, challengeBytes, grind, makeProof, reportPurpose } from "../../ui/src/ante.ts";

export const MAX_TRACKS = 50; // the reports contract refuses a track index >= 50

/** Lowercase, no accents, no (brackets), no punctuation: "Señorita (Remastered)" ~ "senorita". */
export const norm = (s) =>
  String(s ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\(.*?\)|\[.*?\]/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Releases still listed in the directory (not taken down, not blocked), newest first. */
export function liveReleases(dir) {
  const blocked = new Set(dir?.blocked?.list ?? []);
  return Object.entries(dir?.entries ?? {})
    .filter(([id, e]) => e && !e.removed && !blocked.has(id) && typeof e.title === "string" && typeof e.artist === "string")
    .map(([instance, e]) => ({ instance, title: e.title, artist: e.artist, ts: e.ts }))
    .sort((a, b) => b.ts - a.ts);
}

/** The signed release state's tracks as `[{ i, title }]` (none for a tombstone or unparsable state). */
export function trackTitles(releaseState) {
  try {
    const m = JSON.parse(JSON.parse(releaseState).meta_json);
    if (m.deleted || !Array.isArray(m.tracks)) return { artist: "", tracks: [] };
    return { artist: String(m.artist ?? ""), tracks: m.tracks.slice(0, MAX_TRACKS).map((t, i) => ({ i, title: String(t?.title ?? "") })).filter((t) => norm(t.title)) };
  } catch {
    return { artist: "", tracks: [] };
  }
}

const lucene = (s) => s.replace(/["\\]/g, " ");
export const mbUrl = (artist, title) =>
  `https://musicbrainz.org/ws/2/recording?fmt=json&limit=5&query=${encodeURIComponent(`recording:"${lucene(title)}" AND artist:"${lucene(artist)}"`)}`;

/** The MusicBrainz recording that has this exact title (normalised) by this artist, or null. A loose hit is not a match:
 *  the report asks a person to look, so it must name something real. */
export function mbMatch(json, artist, title) {
  for (const r of json?.recordings ?? []) {
    if (!(r.score >= 90) || norm(r.title) !== norm(title)) continue;
    const by = (r["artist-credit"] ?? []).map((c) => c?.name ?? c?.artist?.name).filter(Boolean);
    if (by.some((n) => norm(n) === norm(artist))) return { mbid: String(r.id), title: r.title, artist: by.join(", ") };
  }
  return null;
}

/** The report body, as ui/src/ante.ts ReportBody; "[AI]" tells the moderator who is speaking. */
export const reportOf = (target, track, hit, ts) => ({
  target, track, kind: "copyright", contact: "", ts,
  note: `[AI] "${hit.title}" by ${hit.artist} exists on MusicBrainz (recording ${hit.mbid}); check the uploader owns it.`.replace(/\p{Cc}+/gu, " ").slice(0, 300),
});

/** The reports-contract delta that files `report` (key `<target>:<track>:<ante identity>`), with the same ante proof the
 *  site makes (ui/src/ante.ts): the bot holds its identity key itself, so it signs where the site asks the ante delegate. */
export async function reportDelta(sk, report, ts = Date.now()) {
  const purpose = reportPurpose(report), vk = await ed.getPublicKeyAsync(sk);
  const { bytes } = await makeProof(sk, purpose, await grind(challengeBytes(purpose, vk), REPORT_BITS), ts);
  const a = bytesToHex(vk);
  return { reports: { [`${report.target}:${report.track}:${a}`]: { ...report, a, proof: bytesToHex(bytes) } } };
}
