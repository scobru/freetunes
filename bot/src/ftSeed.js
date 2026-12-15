// FreeTunes seeding, no network (see main.js ftSeedPass): the audio and cover of a release are chunk contracts of their own.
// Fetching them makes this node hold the songs (a backup copy, not an availability guarantee). Pure, so it is tested
// with fakes: the reads are injected.

const ID_RE = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/; // an instance id: 32 bytes, base58
export const MAX_IDS = 5000; // per release: a sane ceiling on what one signed state can make the bot fetch

/** The chunk ids a release state names: `cover` (when valid) and the audio `chunks`, each once, in order. A tombstone or
 *  unparsable state names none. The state comes from the network, so only well-formed ids are kept. */
export function releaseChunks(state) {
  try {
    const m = JSON.parse(JSON.parse(state).meta_json);
    if (m.deleted || !Array.isArray(m.tracks)) return { chunks: [] };
    const cover = typeof m.cover?.addr === "string" && ID_RE.test(m.cover.addr) ? m.cover.addr : undefined;
    const ids = new Set();
    for (const t of m.tracks) for (const c of Array.isArray(t?.chunks) ? t.chunks : []) if (typeof c?.a === "string" && ID_RE.test(c.a)) ids.add(c.a);
    ids.delete(cover);
    return { ...(cover && { cover }), chunks: [...ids].slice(0, MAX_IDS - (cover ? 1 : 0)) };
  } catch {
    return { chunks: [] };
  }
}

/** The release instances with a "copyright" report in FreeTunes' reports contract state (keys `<target>:<track>:<identity>`).
 *  Bad JSON gives an empty set: the caller must treat a failed read as "do not seed", never as "no reports". */
export function copyrightTargets(reportsText) {
  try {
    const r = JSON.parse(reportsText)?.reports ?? {};
    return new Set(Object.values(r).filter((e) => e?.kind === "copyright" && typeof e.target === "string").map((e) => e.target));
  } catch {
    return new Set();
  }
}

/**
 * Fetch the chunks of up to `limits.perPass` releases (newest first) not yet seeded. `saved` is `{ done: ["<instance>@<ts>"],
 * chunks: { "<id>": bytes } }` (not changed; the new one is returned). `getState(instance)` gives a release's state text,
 * `getChunk(id)` fetches a chunk and gives its size in bytes; both throw when unreachable (the release is tried again
 * next pass, its other chunks still tried now). A release enters `done` once every chunk is in `chunks`, so a chunk shared
 * by two releases, or one that already arrived, is fetched and counted once. Stops with `stopped: "ceiling"` as soon as
 * the bytes held reach `limits.maxBytes` (a chunk's size is known only after the fetch: it may overshoot by one chunk).
 */
export async function seedPass({ releases, reported = new Set(), saved = {}, limits, getState, getChunk }) {
  const done = new Set(saved.done ?? []);
  const chunks = { ...saved.chunks };
  const total = () => Object.values(chunks).reduce((s, b) => s + b, 0);
  const r = { fetched: 0, bytes: 0, stopped: null };
  let attempted = 0;
  for (const rel of releases) {
    const mark = `${rel.instance}@${rel.ts}`;
    if (done.has(mark) || reported.has(rel.instance)) continue;
    if (attempted >= limits.perPass) break;
    attempted++;
    let ids;
    try {
      const { cover, chunks: audio } = releaseChunks(await getState(rel.instance));
      ids = cover ? [cover, ...audio] : audio;
    } catch {
      continue; // not reachable now: next pass
    }
    let complete = true;
    for (const id of ids) {
      if (id in chunks) continue;
      if (total() >= limits.maxBytes) { r.stopped = "ceiling"; break; }
      try {
        const bytes = await getChunk(id);
        chunks[id] = bytes;
        r.fetched++, r.bytes += bytes;
      } catch {
        complete = false; // retried next pass
      }
    }
    if (r.stopped) break;
    if (complete) done.add(mark);
  }
  return { saved: { done: [...done], chunks }, ...r };
}
