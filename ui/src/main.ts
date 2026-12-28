import "./style.css";
import { peaksOf, readTags, wavePath } from "./tags";
import { unzip } from "./zip";
import { buildFix, buildPrompt, extractCode } from "./walzerPrompt";
import {
  APP_PATH_HEX, blockReleases, createLocalIdentity, deleteRelease, finishSignIn, flushKnown, officialViso, fmtTime, getChunk,
  isRemoved, LICENSES, listRelease, loadComments, loadDirectory, loadRelease, makeCover, onRemoteChange, peekIdentity, personaName, publishRelease,
  localIdentityKey, postComment, putChunk, removeComment, signOut, takeDownOld, splitMp3, toMp3, decodeAudio, startSignIn, storeGet, storePut, Streamer, updateRelease,
  watchRelease, loadReports, reportsFor, sendReport, ReportDeclined, WHOLE_RELEASE,
  FREETUNES_MAINTAINER, FREETUNES_DEFAULT_MODS, isMaintainer, isModerator,
  type ReportsState, type Kind, type ChunkRef, type CommentsState, type Identity, type Mp3Piece, type Release, type TrackMeta, type ReleaseMeta,
  type DirEntry, encodeFEC, publishCollection, loadCollection, updateCollection, deleteCollection,
  type CollectionItem, type CollectionMeta, loadLabelNames, loadLabelsState, claimLabel, labelKey, updateLabelPins, type LabelClaim,
  moderateReports, type ReportsModerationState,
  LEGACY_DIRECTORY_ID, LEGACY_LABELS_ID, LEGACY_REPORTS_ID, scanLegacyMigration, runLegacyMigration, type LegacyMigrationScan,
} from "./lib";

const app = document.getElementById("app")!;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const $ = <T extends HTMLElement>(sel: string, root: ParentNode = app) => root.querySelector(sel) as T;
// page URL without the container's ?__sandbox=1 query
const pageUrl = (hash: string) => `${location.protocol}//${location.host}${location.pathname}${hash}`;

const CHUNK_BYTES = 512 * 1024; // small enough to start playing quickly, far below the 50 MiB state limit
const MAX_TRACK_BYTES = 60 * 1024 * 1024;
const MAX_RELEASE_BYTES = 250 * 1024 * 1024;
const MAX_TRACKS = 30;

const RIGHTS_TEXT =
  "I confirm that this music is mine, or in the public domain, or licensed so that I may publish it (for example " +
  "Creative Commons). I understand that it will be public and permanent: Freenet cannot erase it.";

const ICON_PLAY = `<svg class="play-ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1.5v13l11-6.5z"/></svg>`;
const ICON_CHAT = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2.5h12v8H8.5L5 13.5v-3H2z"/></svg>`;
const ICON_FLAG = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1.5h1.5V15H3zM5 2h8l-2 3 2 3H5z"/></svg>`;
const ICON_LINK = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 9.5l3-3M7 4.5l1.5-1.5a2.5 2.5 0 013.5 3.5L10.5 8M9 11.5L7.5 13A2.5 2.5 0 014 9.5L5.5 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
const ICON_PAUSE = `<svg class="pause-ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1.5h3.5v13H3zM9.5 1.5H13v13H9.5z"/></svg>`;

// ---------------- route ----------------
// route: #/ explore | #/artists | #/search[/<query>] | #/create | #/publish | #/identity | #/r/<id>.<params>[/<track index>] | #/edit/<id>.<params> | #/a/<owner key> artist | #/admin
function route() {
  // inside the Freenet container, keep the address bar in sync so the URL is shareable
  if (window.parent !== window) parent.postMessage({ __freenet_shell__: true, type: "hash", hash: location.hash || "#/" }, "*");
  const h = location.hash;
  const q = new URLSearchParams(location.search);
  if (q.has("viso") || q.has("whoiam")) return signInCallback(q);
  const here = h === "#/publish" ? "publish" : h === "#/create" ? "create" : h === "#/identity" ? "identity" : h === "#/artists" ? "artists" : h === "#/library" ? "library" : h === "#/labels" ? "labels" : h.startsWith("#/radio") ? "radio" : h === "" || h === "#/" ? "explore" : "";
  document.querySelectorAll<HTMLElement>("[data-nav]").forEach((a) => a.toggleAttribute("aria-current", a.dataset.nav === here));
  window.scrollTo(0, 0);

  if (h === "#/publish") return publishPage();
  if (h === "#/create") return createPage();
  if (h === "#/identity") return identityPage();
  if (h === "#/admin") return admin();
  if (h === "#/artists") return artistsPage();
  if (h === "#/library") return libraryPage();
  if (h === "#/labels") return labelsPage();
  const rad = h.match(/^#\/radio(?:\/(follows|[0-9a-f]{64}))?$/);
  if (rad) return radioPage(rad[1]);
  const col = h.match(/^#\/c\/([1-9A-HJ-NP-Za-km-z]+)\.([0-9a-f]{96,})$/);
  if (col) return collectionPage(col[1], col[2]);
  if (h.startsWith("#/search")) {
    const raw = h.slice(8).replace(/^\/?(\?q=)?/, "");
    return searchPage(decodeURIComponent(raw));
  }
  const ar = h.match(/^#\/a\/([0-9a-f]{64})(?:\/(.+))?$/);
  if (ar) return artistPage(ar[1], ar[2] ? decodeURIComponent(ar[2]) : undefined);
  const m = h.match(/^#\/(r|edit)\/([1-9A-HJ-NP-Za-km-z]+)\.([0-9a-f]{96,})(?:\/(\d+))?$/);
  if (m?.[1] === "edit") return editPage(m[2], m[3]);
  return m ? releasePage(m[2], m[3], m[4] ? Number(m[4]) : -1) : explore();
}

// ---------------- helpers ----------------
const hueOf = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 360;

const coverCache = new Map<string, Promise<string>>();
const coverUrl = (addr: string) => {
  let p = coverCache.get(addr);
  if (!p) coverCache.set(addr, (p = getChunk(addr).then((b) => URL.createObjectURL(new Blob([b as BlobPart], { type: "image/jpeg" })))));
  return p;
};

/** Cover art: a flat tint from the id until the real image loads (see `lazyCovers`). */
const art = (id: string, title: string, cover?: string, cls = "") =>
  `<div class="art ${cls}" style="--h:${hueOf(id)}"><span>${esc((title.trim()[0] ?? "♪"))}</span>${cover ? `<img data-cover="${esc(cover)}" alt="" />` : ""}</div>`;

/** Load covers only when they scroll into view: every one is a separate fetch from the node. */
function lazyCovers(root: ParentNode) {
  const io = new IntersectionObserver((entries) => entries.forEach((e) => {
    if (!e.isIntersecting) return;
    io.unobserve(e.target);
    const img = e.target as HTMLImageElement;
    void coverUrl(img.dataset.cover!).then((u) => { img.src = u; img.classList.add("on"); img.parentElement?.classList.add("loaded"); }).catch(() => {});
  }), { rootMargin: "200px" });
  root.querySelectorAll<HTMLImageElement>("img[data-cover]").forEach((i) => io.observe(i));
}

const card = (hash: string, id: string, title: string, artist: string, cover?: string, extra = "", extraAttr = "") =>
  `<a class="rel" href="${esc(hash)}" ${extraAttr}>${art(id, title, cover)}<b>${esc(title)}</b><small>${esc(artist)}${extra}</small></a>`;

// ---------------- track caching & indexing for instant search ----------------
interface CachedTrack {
  albumId: string;
  albumParams: string;
  albumTitle: string;
  artist: string;
  cover?: string;
  trackIndex: number;
  trackTitle: string;
  durationMs: number;
}

let trackCache: CachedTrack[] = [];
try {
  trackCache = JSON.parse(localStorage.getItem("ft-track-cache") || "[]");
} catch {}

function saveTrackCache(tracks: CachedTrack[]) {
  const map = new Map<string, CachedTrack>();
  for (const t of trackCache) map.set(`${t.albumId}:${t.trackIndex}`, t);
  for (const t of tracks) map.set(`${t.albumId}:${t.trackIndex}`, t);
  trackCache = Array.from(map.values()).slice(-2500);
  try { localStorage.setItem("ft-track-cache", JSON.stringify(trackCache)); } catch {}
}

function indexReleaseTracks(instance: string, params: string, meta: ReleaseMeta) {
  if (!meta.tracks) return;
  const list: CachedTrack[] = meta.tracks.map((t, i) => ({
    albumId: instance,
    albumParams: params,
    albumTitle: meta.title,
    artist: meta.artist,
    cover: meta.cover?.addr,
    trackIndex: i,
    trackTitle: t.title,
    durationMs: t.chunks.reduce((s, c) => s + c.ms, 0),
  }));
  saveTrackCache(list);
}

// ---------------- artist profile caching & management ----------------
export interface ArtistProfile {
  avatar?: string;
  bio?: string;
  /** Donation links and crypto addresses, one per line. */
  support?: string;
  name?: string;
  updatedAt?: number;
}

/** Donation lines: http(s) URLs become links, anything else (e.g. "BTC: bc1...") is shown as selectable text. */
function supportHtml(text?: string): string {
  const lines = (text ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 10);
  if (!lines.length) return "";
  return `<ul class="support">${lines.map((l) => /^https?:\/\/\S+$/i.test(l)
    ? `<li><a href="${esc(l)}" target="_blank" rel="noopener noreferrer nofollow">${esc(l)}</a></li>`
    : `<li><code style="user-select:all; word-break:break-all;">${esc(l)}</code></li>`).join("")}</ul>`;
}

const profileCache = new Map<string, ArtistProfile>();

export function artistProfileKey(pk: string, artistName?: string): string {
  const norm = artistName?.trim().toLowerCase();
  return norm ? `profile:${pk}:${norm}` : `profile:${pk}`;
}

export async function getArtistProfile(pk: string, artistName?: string): Promise<ArtistProfile | null> {
  const key = artistProfileKey(pk, artistName);
  if (profileCache.has(key)) return profileCache.get(key)!;
  try {
    const raw = await storeGet(key);
    if (raw) {
      const p = JSON.parse(raw) as ArtistProfile;
      profileCache.set(key, p);
      return p;
    }
  } catch {}
  try {
    const raw = localStorage.getItem(`ft-${key}`);
    if (raw) {
      const p = JSON.parse(raw) as ArtistProfile;
      profileCache.set(key, p);
      return p;
    }
  } catch {}

  // Fallback to legacy profile:pk if specific artist profile was not found
  if (artistName) {
    try {
      const legacyRaw = (await storeGet(`profile:${pk}`)) || localStorage.getItem(`ft-profile-${pk}`);
      if (legacyRaw) {
        const p = JSON.parse(legacyRaw) as ArtistProfile;
        if (!p.name || p.name.trim().toLowerCase() === artistName.trim().toLowerCase()) {
          return p;
        }
      }
    } catch {}
  }
  return null;
}

export async function saveArtistProfile(
  pk: string,
  artistNameOrProf: string | Partial<ArtistProfile>,
  maybeProf?: Partial<ArtistProfile>
): Promise<ArtistProfile> {
  let artistName: string | undefined;
  let prof: Partial<ArtistProfile>;
  if (typeof artistNameOrProf === "string") {
    artistName = artistNameOrProf;
    prof = maybeProf || {};
  } else {
    prof = artistNameOrProf;
    artistName = prof.name;
  }
  const key = artistProfileKey(pk, artistName);
  const existing = await getArtistProfile(pk, artistName);
  const merged: ArtistProfile = { ...existing, ...prof, name: prof.name || artistName || existing?.name, updatedAt: Date.now() };
  profileCache.set(key, merged);
  const str = JSON.stringify(merged);
  try { localStorage.setItem(`ft-${key}`, str); } catch {}
  try { await storePut(key, str); } catch {}
  // Also keep generic profile:pk updated if none set
  try {
    const gen = await storeGet(`profile:${pk}`);
    if (!gen) await storePut(`profile:${pk}`, str);
  } catch {}
  return merged;
}

// ---------------- creator managed artists ----------------
export async function getMyArtists(): Promise<string[]> {
  const set = new Set<string>();
  try {
    const raw = await storeGet("my-artists");
    if (raw) {
      for (const a of JSON.parse(raw)) if (typeof a === "string" && a.trim()) set.add(a.trim());
    }
  } catch {}
  for (const r of await myReleases()) {
    if (r.artist?.trim()) set.add(r.artist.trim());
  }
  const defaultArtist = await storeGet("artist");
  if (defaultArtist?.trim()) set.add(defaultArtist.trim());
  return Array.from(set);
}

export async function addMyArtist(name: string) {
  const norm = name.trim();
  if (!norm) return;
  const current = await getMyArtists();
  if (!current.some((a) => a.toLowerCase() === norm.toLowerCase())) {
    current.push(norm);
    try { await storePut("my-artists", JSON.stringify(current)); } catch {}
  }
}

// ---------------- creator name helper functions ----------------
export async function getCreatorName(pk?: string): Promise<string | null> {
  try {
    if (pk) {
      const perPk = await storeGet(`creator-name:${pk}`);
      if (perPk?.trim()) return perPk.trim();
      if (typeof localStorage !== "undefined") {
        const localPk = localStorage.getItem(`ft-creator-name-${pk}`);
        if (localPk?.trim()) return localPk.trim();
      }
      const prof = await getArtistProfile(pk);
      if (prof?.name?.trim()) return prof.name.trim();
    }
    const globalName = await storeGet("creator-name");
    if (globalName?.trim()) return globalName.trim();
    if (typeof localStorage !== "undefined") {
      const local = localStorage.getItem("ft-creator-name");
      if (local?.trim()) return local.trim();
    }
  } catch {}
  return null;
}

export async function setCreatorName(name: string, pk?: string): Promise<void> {
  const norm = name.trim();
  try {
    if (norm) {
      await storePut("creator-name", norm);
      if (typeof localStorage !== "undefined") localStorage.setItem("ft-creator-name", norm);
      if (pk) {
        await storePut(`creator-name:${pk}`, norm);
        if (typeof localStorage !== "undefined") localStorage.setItem(`ft-creator-name-${pk}`, norm);
        await saveArtistProfile(pk, { name: norm });
      }
    } else {
      await storePut("creator-name", "");
      if (typeof localStorage !== "undefined") localStorage.removeItem("ft-creator-name");
      if (pk) {
        await storePut(`creator-name:${pk}`, "");
        if (typeof localStorage !== "undefined") localStorage.removeItem(`ft-creator-name-${pk}`);
      }
    }
  } catch {}
}

// ---------------- my releases (kept by the identity delegate, or localStorage as a fallback) ----------------
type Saved = { title: string; artist: string; hash: string; cover?: string; creator?: string };
const myReleases = async (): Promise<Saved[]> => { try { return JSON.parse((await storeGet("releases")) ?? "[]"); } catch { return []; } };
const saveRelease = async (r: Saved) => storePut("releases", JSON.stringify([r, ...(await myReleases()).filter((x) => x.hash !== r.hash)]));
const forgetRelease = async (hash: string) => storePut("releases", JSON.stringify((await myReleases()).filter((x) => x.hash !== hash)));
const idOfHash = (hash: string) => hash.split("/")[2]?.split(".")[0] ?? hash;

// ---------------- search catalog logic ----------------
async function searchCatalog(query: string) {
  const q = query.trim().toLowerCase();
  const dir = await loadDirectory().catch(() => ({ entries: {}, blocked: { ts: 0, list: [], sig: "" } }));
  const rows = Object.entries(dir.entries).filter(([, e]) => !e.removed);

  // Group by artist (pk + artist name)
  const artistMap = new Map<string, { pk: string; name: string; releases: typeof rows; latestCover?: string; latestTs: number }>();
  for (const [id, e] of rows) {
    const pk = e.params.slice(0, 64);
    const aName = e.artist.trim();
    const aKey = `${pk}::${aName.toLowerCase()}`;
    const ex = artistMap.get(aKey);
    if (!ex) {
      artistMap.set(aKey, { pk, name: aName, releases: [[id, e]], latestCover: e.cover, latestTs: e.ts });
    } else {
      ex.releases.push([id, e]);
      if (e.ts > ex.latestTs) { ex.latestTs = e.ts; if (e.cover) ex.latestCover = e.cover; }
    }
  }

  const artists = q ? Array.from(artistMap.values()).filter((a) => a.name.toLowerCase().includes(q) || a.pk.startsWith(q)) : Array.from(artistMap.values());
  const albums = q ? rows.filter(([, e]) => e.title.toLowerCase().includes(q) || e.artist.toLowerCase().includes(q)) : rows;
  const tracks = q ? trackCache.filter((t) => t.trackTitle.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q) || t.albumTitle.toLowerCase().includes(q)) : trackCache;

  return { artists, albums, tracks, allRows: rows };
}

// ---------------- header search bar ----------------
function initHeaderSearch() {
  const form = document.getElementById("header-search-form") as HTMLFormElement | null;
  const input = document.getElementById("header-search-input") as HTMLInputElement | null;
  const quick = document.getElementById("search-quick-results") as HTMLElement | null;
  if (!form || !input || !quick) return;

  const closeQuick = () => { quick.hidden = true; quick.innerHTML = ""; };

  form.onsubmit = (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (q) {
      closeQuick();
      location.hash = `#/search/${encodeURIComponent(q)}`;
    }
  };

  let debounceTimer: ReturnType<typeof setTimeout>;
  input.oninput = () => {
    clearTimeout(debounceTimer);
    const q = input.value.trim();
    if (!q) return closeQuick();
    debounceTimer = setTimeout(async () => {
      try {
        const { artists, albums, tracks } = await searchCatalog(q);
        if (!input.value.trim()) return closeQuick();
        if (!artists.length && !albums.length && !tracks.length) {
          quick.innerHTML = `<div class="quick-empty">No results for “${esc(q)}”. <a href="#/search/${encodeURIComponent(q)}">Open full search</a></div>`;
          quick.hidden = false;
          return;
        }
        quick.innerHTML = `
          ${artists.length ? `
            <div class="quick-section">
              <span class="quick-label">Artists</span>
              ${artists.slice(0, 3).map((a) => `
                <a class="quick-item" href="#/a/${esc(a.pk)}/${encodeURIComponent(a.name)}">
                  <span class="quick-dot">●</span>
                  <b>${esc(a.name)}</b>
                  <small class="muted">${a.releases.length} rel</small>
                </a>
              `).join("")}
            </div>
          ` : ""}
          ${albums.length ? `
            <div class="quick-section">
              <span class="quick-label">Albums</span>
              ${albums.slice(0, 3).map(([id, e]) => `
                <a class="quick-item" href="#/r/${id}.${e.params}">
                  <span class="quick-dot">💿</span>
                  <b>${esc(e.title)}</b>
                  <small class="muted">by ${esc(e.artist)}</small>
                </a>
              `).join("")}
            </div>
          ` : ""}
          ${tracks.length ? `
            <div class="quick-section">
              <span class="quick-label">Songs</span>
              ${tracks.slice(0, 3).map((t) => `
                <a class="quick-item" href="#/r/${t.albumId}.${t.albumParams}/${t.trackIndex}">
                  <span class="quick-dot">▶</span>
                  <b>${esc(t.trackTitle)}</b>
                  <small class="muted">${esc(t.artist)}</small>
                </a>
              `).join("")}
            </div>
          ` : ""}
          <a class="quick-all" href="#/search/${encodeURIComponent(q)}">See all results for “${esc(q)}” →</a>
        `;
        quick.hidden = false;
      } catch {}
    }, 180);
  };

  document.addEventListener("click", (e) => {
    if (!form.contains(e.target as Node) && !quick.contains(e.target as Node)) {
      closeQuick();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeQuick();
  });
}

// ---------------- explore ----------------
async function explore() {
  app.innerHTML = `
    <section class="hero">
      <h1>Music on Freenet.</h1>
      <p>Discover, stream, and publish music with no servers and no middleman. Pure peer-to-peer music in Bandcamp style.</p>
      <div class="hero-actions">
        <a class="btn primary" href="#/publish">Publish a release</a>
        <a class="btn" href="#/artists">Browse artists</a>
      </div>
    </section>
    <div id="mine"></div>
    <h2>Latest releases</h2>
    <div id="list"><p class="muted">Loading... (the first visit on a node can take up to 30 s)</p></div>`;

  void myReleases().then((all) => {
    const isOld = (r: Saved) => (r.hash.split(".")[1] ?? "").length === 96;
    const mine = all.filter((r) => !isOld(r)), old = all.filter(isOld);
    $("#mine").innerHTML = (mine.length ? `<h2>Your releases</h2><div class="grid">${mine.map((r) => card(r.hash, idOfHash(r.hash), r.title, r.artist, r.cover)).join("")}</div>` : "") +
      (old.length ? `<h2>Old releases</h2><p class="muted"><small>Published before Viso sign-in. Taking one down replaces it with a signed notice, as Remove release did; the audio chunks stay on Freenet.</small></p>
        <ul class="old">${old.map((r) => `<li><a href="${esc(r.hash)}">${esc(r.title)}</a> <button type="button" class="danger" data-down="${esc(r.hash)}">Take down</button> <button type="button" data-forget="${esc(r.hash)}">Forget</button> <small class="muted" data-out="${esc(r.hash)}"></small></li>`).join("")}</ul>` : "");
    lazyCovers($("#mine"));
    const out = (h: string) => app.querySelector<HTMLElement>(`[data-out="${CSS.escape(h)}"]`)!;
    app.querySelectorAll<HTMLButtonElement>("[data-down]").forEach((b) => (b.onclick = async () => {
      const h = b.dataset.down!, [inst, params] = h.slice(4).split(".");
      if (!confirm("Take this release down? It cannot be undone.")) return;
      b.disabled = true; out(h).textContent = "Taking down...";
      try { await takeDownOld(inst, params); await forgetRelease(h); void explore(); }
      catch (e) { out(h).textContent = String((e as Error).message ?? e); b.disabled = false; }
    }));
    app.querySelectorAll<HTMLButtonElement>("[data-forget]").forEach((b) => (b.onclick = async () => { await forgetRelease(b.dataset.forget!); void explore(); }));
  });

  try {
    const rows = Object.entries((await loadDirectory()).entries).filter(([, e]) => !e.removed).sort(([, a], [, b]) => b.ts - a.ts);
    $("#list").innerHTML = rows.length
      ? `<div class="grid">${rows.map(([id, e]) => card(`#/r/${id}.${e.params}`, id, e.title, e.artist, e.cover, ` · ${new Date(e.ts).toLocaleDateString()}`)).join("")}</div>`
      : `<div class="empty">No releases listed yet. Be the first to publish one.</div>`;
    lazyCovers($("#list"));
  } catch (e) { $("#list").innerHTML = `<p class="err">Could not load the directory: ${esc(String(e))}</p>`; }
}

// ---------------- artists directory tab (#/artists) ----------------
async function artistsPage() {
  app.innerHTML = `
    <div class="bc-section-header">
      <div>
        <p class="eyebrow">Catalog</p>
        <h1>All Artists</h1>
        <p class="muted">Musicians, bands, and sound creators publishing on FreeTunes.</p>
      </div>
      <div class="artists-controls">
        <input type="search" id="artist-filter" placeholder="Filter artists by name..." autocomplete="off" />
      </div>
    </div>
    <div id="artists-list"><p class="muted">Loading artists from directory...</p></div>`;

  try {
    const dir = await loadDirectory();
    const rows = Object.entries(dir.entries).filter(([, e]) => !e.removed);

    const artists = new Map<string, {
      pk: string;
      name: string;
      releases: { id: string; params: string; title: string; cover?: string; ts: number }[];
      latestTs: number;
      latestCover?: string;
    }>();

    for (const [id, e] of rows) {
      const pk = e.params.slice(0, 64);
      const aName = e.artist.trim();
      const aKey = `${pk}::${aName.toLowerCase()}`;
      let a = artists.get(aKey);
      if (!a) {
        a = { pk, name: aName, releases: [], latestTs: e.ts, latestCover: e.cover };
        artists.set(aKey, a);
      }
      a.releases.push({ id, params: e.params, title: e.title, cover: e.cover, ts: e.ts });
      if (e.ts > a.latestTs) {
        a.latestTs = e.ts;
        if (e.cover) a.latestCover = e.cover;
      }
    }

    const artistList = Array.from(artists.values()).sort((a, b) => b.releases.length - a.releases.length || b.latestTs - a.latestTs);
    const profMap = new Map<string, ArtistProfile>();
    await Promise.all(artistList.map(async (a) => {
      const p = await getArtistProfile(a.pk, a.name);
      if (p) profMap.set(`${a.pk}::${a.name.toLowerCase()}`, p);
    }));

    const render = (filter = "") => {
      const f = filter.toLowerCase().trim();
      const filtered = artistList.filter((a) => {
        const p = profMap.get(`${a.pk}::${a.name.toLowerCase()}`);
        const nm = p?.name || a.name;
        return nm.toLowerCase().includes(f) || a.pk.startsWith(f);
      });
      const box = $("#artists-list");
      if (!filtered.length) {
        box.innerHTML = `<div class="empty">No artists found${f ? ` matching “${esc(filter)}”` : ""}.</div>`;
        return;
      }
      box.innerHTML = `
        <div class="artists-grid">
          ${filtered.map((a) => {
            const p = profMap.get(`${a.pk}::${a.name.toLowerCase()}`);
            const aName = p?.name || a.name;
            const aAvatar = p?.avatar || a.latestCover;
            return `
            <a class="artist-card card" href="#/a/${esc(a.pk)}/${encodeURIComponent(a.name)}">
              <div class="artist-card-top">
                <div class="artist-avatar" style="--h:${hueOf(a.pk + a.name)}">
                  ${aAvatar ? `<img data-cover="${esc(aAvatar)}" alt="" />` : ""}
                  <span>${esc((aName.trim()[0] ?? "A").toUpperCase())}</span>
                </div>
                <div class="artist-card-info">
                  <h3 class="artist-card-name">${esc(aName)}</h3>
                  <div class="chips">
                    <span class="chip hot">${a.releases.length} release${a.releases.length === 1 ? "" : "s"}</span>
                    <span class="chip" title="Publisher: ${esc(a.pk)}">by ${esc(personaName(a.pk).slice(0, 6))}…</span>
                  </div>
                </div>
              </div>
              ${a.releases.length ? `
                <div class="artist-card-disco">
                  ${a.releases.slice(0, 4).map((r) => `
                    <div class="artist-disco-thumb" title="${esc(r.title)}">
                      ${art(r.id, r.title, r.cover, "mini-art")}
                    </div>
                  `).join("")}
                </div>
              ` : ""}
            </a>`;
          }).join("")}
        </div>`;
      lazyCovers(box);
    };

    render();
    const filterInput = $<HTMLInputElement>("#artist-filter");
    if (filterInput) filterInput.oninput = () => render(filterInput.value);
  } catch (e) {
    $("#artists-list").innerHTML = `<p class="err">Could not load artists: ${esc(String(e))}</p>`;
  }
}

// ---------------- search page (#/search[/<query>]) ----------------
async function searchPage(initialQuery = "") {
  app.innerHTML = `
    <div class="bc-search-page">
      <div class="search-hero">
        <p class="eyebrow">Search</p>
        <h1>Search Catalog</h1>
        <p class="muted">Find artists, releases, and individual songs on FreeTunes.</p>
        <div class="search-input-wrap">
          <svg class="search-ic" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path d="M11.742 10.344a6.5 6.5 0 1 0-1.397 1.398h-.001c.03.04.062.078.098.115l3.85 3.85a1 1 0 0 0 1.415-1.414l-3.85-3.85a1.007 1.007 0 0 0-.115-.1zM12 6.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0z" fill="currentColor"/>
          </svg>
          <input id="search-main-input" type="search" placeholder="Type artist name, album, or song title..." value="${esc(initialQuery)}" autofocus />
          <button id="search-clear-btn" type="button" class="search-clear-btn" ${initialQuery ? "" : "hidden"}>✕</button>
        </div>
      </div>
      <div class="search-tabs">
        <button type="button" class="search-tab on" data-tab="all">All</button>
        <button type="button" class="search-tab" data-tab="artists">Artists <span id="cnt-artists" class="tab-count"></span></button>
        <button type="button" class="search-tab" data-tab="albums">Albums <span id="cnt-albums" class="tab-count"></span></button>
        <button type="button" class="search-tab" data-tab="tracks">Songs <span id="cnt-tracks" class="tab-count"></span></button>
      </div>
      <div id="search-results"><p class="muted">Loading search data...</p></div>
    </div>`;

  let currentTab = "all";
  const searchInput = $<HTMLInputElement>("#search-main-input");
  const clearBtn = $<HTMLButtonElement>("#search-clear-btn");
  const resultsBox = $("#search-results");

  const runSearch = async () => {
    const q = searchInput.value.trim();
    clearBtn.hidden = !q;
    const { artists, albums, tracks, allRows } = await searchCatalog(q);

    $<HTMLElement>("#cnt-artists").textContent = `(${artists.length})`;
    $<HTMLElement>("#cnt-albums").textContent = `(${albums.length})`;
    $<HTMLElement>("#cnt-tracks").textContent = `(${tracks.length})`;

    if (!q) {
      resultsBox.innerHTML = `
        <div class="empty">Type a song, artist, or album name above to search across FreeTunes.</div>
        <h3 class="search-group-title">Browse all albums (${allRows.length})</h3>
        <div class="grid">${allRows.slice(0, 18).map(([id, e]) => card(`#/r/${id}.${e.params}`, id, e.title, e.artist, e.cover)).join("")}</div>`;
      lazyCovers(resultsBox);
      return;
    }

    if (!artists.length && !albums.length && !tracks.length) {
      resultsBox.innerHTML = `<div class="empty">No artists, albums, or songs matching “${esc(q)}”.</div>`;
      return;
    }

    let html = "";

    // Artists section
    if ((currentTab === "all" || currentTab === "artists") && artists.length) {
      html += `
        <h3 class="search-group-title">Artists <span class="search-group-count">(${artists.length})</span></h3>
        <div class="artists-grid">
          ${artists.map((a) => `
            <a class="artist-card card" href="#/a/${esc(a.pk)}/${encodeURIComponent(a.name)}">
              <div class="artist-card-top">
                <div class="artist-avatar" style="--h:${hueOf(a.pk + a.name)}">
                  ${a.latestCover ? `<img data-cover="${esc(a.latestCover)}" alt="" />` : ""}
                  <span>${esc((a.name.trim()[0] ?? "A").toUpperCase())}</span>
                </div>
                <div class="artist-card-info">
                  <h3 class="artist-card-name">${esc(a.name)}</h3>
                  <div class="chips"><span class="chip hot">${a.releases.length} release${a.releases.length === 1 ? "" : "s"}</span></div>
                </div>
              </div>
            </a>
          `).join("")}
        </div>`;
    }

    // Songs section
    if ((currentTab === "all" || currentTab === "tracks") && tracks.length) {
      html += `
        <h3 class="search-group-title">Songs <span class="search-group-count">(${tracks.length})</span></h3>
        <ul class="track-results-list">
          ${tracks.map((t) => `
            <li class="track-result-item">
              <a class="track-result-play" href="#/r/${t.albumId}.${t.albumParams}/${t.trackIndex}" title="Play ${esc(t.trackTitle)}">
                ${ICON_PLAY}
              </a>
              <div class="track-result-info">
                <a class="track-result-title" href="#/r/${t.albumId}.${t.albumParams}/${t.trackIndex}">${esc(t.trackTitle)}</a>
                <span class="track-result-meta">
                  from <a href="#/r/${t.albumId}.${t.albumParams}">${esc(t.albumTitle)}</a> by <b>${esc(t.artist)}</b>
                </span>
              </div>
              <span class="track-result-time">${fmtTime(t.durationMs)}</span>
            </li>
          `).join("")}
        </ul>`;
    }

    // Albums section
    if ((currentTab === "all" || currentTab === "albums") && albums.length) {
      html += `
        <h3 class="search-group-title">Albums <span class="search-group-count">(${albums.length})</span></h3>
        <div class="grid">
          ${albums.map(([id, e]) => card(`#/r/${id}.${e.params}`, id, e.title, e.artist, e.cover, ` · ${new Date(e.ts).toLocaleDateString()}`)).join("")}
        </div>`;
    }

    resultsBox.innerHTML = html;
    lazyCovers(resultsBox);
  };

  // Progressive background track indexer for unindexed directory releases
  void loadDirectory().then(async (dir) => {
    const unindexed = Object.entries(dir.entries)
      .filter(([id, e]) => !e.removed && !trackCache.some((t) => t.albumId === id))
      .slice(0, 10);
    for (const [id, e] of unindexed) {
      try {
        const rel = await loadRelease(id, e.params);
        indexReleaseTracks(id, e.params, rel.meta);
        if (searchInput.value.trim()) void runSearch();
      } catch {}
    }
  }).catch(() => {});

  app.querySelectorAll<HTMLButtonElement>(".search-tab").forEach((btn) => {
    btn.onclick = () => {
      app.querySelectorAll(".search-tab").forEach((b) => b.classList.remove("on"));
      btn.classList.add("on");
      currentTab = btn.dataset.tab!;
      void runSearch();
    };
  });

  let debounceTimer: ReturnType<typeof setTimeout>;
  searchInput.oninput = () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      const q = searchInput.value.trim();
      history.replaceState(null, "", pageUrl(q ? `#/search/${encodeURIComponent(q)}` : "#/search"));
      void runSearch();
    }, 150);
  };

  clearBtn.onclick = () => {
    searchInput.value = "";
    searchInput.focus();
    history.replaceState(null, "", pageUrl("#/search"));
    void runSearch();
  };

  void runSearch();
}

// ---------------- artist & creator pages ----------------
async function artistPage(pk: string, specificArtist?: string) {
  app.innerHTML = `<p class="muted">Loading... (the first visit on a node can take up to 30 s)</p>`;
  try {
    const [dir, me] = await Promise.all([loadDirectory(), peekIdentity()]);
    const rows = Object.entries(dir.entries).filter(([, e]) => e.params.slice(0, 64) === pk && !e.removed).sort(([, a], [, b]) => b.ts - a.ts);
    const yours = me?.pk === pk;
    const listed = new Set(rows.map(([id]) => id));
    const unlisted = yours ? (await myReleases()).filter((r) => !listed.has(idOfHash(r.hash))) : [];

    const artistNameSet = new Set<string>();
    for (const [, e] of rows) if (e.artist?.trim()) artistNameSet.add(e.artist.trim());
    for (const r of unlisted) if (r.artist?.trim()) artistNameSet.add(r.artist.trim());
    if (yours) {
      for (const a of await getMyArtists()) if (a.trim()) artistNameSet.add(a.trim());
    }
    const allArtists = Array.from(artistNameSet);

    const matchedArtist = specificArtist
      ? allArtists.find((a) => a.toLowerCase() === specificArtist.toLowerCase()) || specificArtist
      : (allArtists.length === 1 ? allArtists[0] : null);

    if (!matchedArtist && allArtists.length > 1) {
      return renderCreatorHub(pk, rows, unlisted, allArtists, yours);
    }

    const artistName = matchedArtist || (rows[0]?.[1].artist ?? unlisted[0]?.artist ?? (yours ? (await storeGet("artist")) : null) ?? "Unknown artist");
    return renderSingleArtist(pk, artistName, rows, unlisted, allArtists, yours);
  } catch (e) {
    app.innerHTML = `<p class="err">Could not load the artist: ${esc(String(e))}</p>`;
  }
}

async function renderCreatorHub(
  pk: string,
  rows: [string, DirEntry][],
  unlisted: Saved[],
  allArtists: string[],
  yours: boolean
) {
  let releaseCreator: string | undefined;
  if (rows.length > 0) {
    try {
      const firstRel = await loadRelease(rows[0][0], rows[0][1].params);
      if (firstRel?.meta?.creator?.trim()) {
        releaseCreator = firstRel.meta.creator.trim();
      }
    } catch {}
  }
  const creatorName = (await getCreatorName(pk)) || releaseCreator || personaName(pk);
  const totalReleases = rows.length + unlisted.length;

  const artistProfiles = new Map<string, ArtistProfile | null>();
  await Promise.all(allArtists.map(async (a) => {
    artistProfiles.set(a.toLowerCase(), await getArtistProfile(pk, a));
  }));

  app.innerHTML = `
    <p><a href="#/artists">← All artists</a></p>
    <div class="bc-section-header">
      <div style="display:flex; align-items:center; gap:18px;">
        <div class="artist-avatar" id="creator-header-avatar" style="--h:${hueOf(pk)}; width:80px; height:80px; font-size:2rem;">
          <span>${esc((creatorName.trim()[0] ?? "C").toUpperCase())}</span>
        </div>
        <div>
          <p class="eyebrow" style="margin-bottom:2px;">Creator & Publisher</p>
          <h1 style="margin-bottom:4px;" id="creator-header-name">${esc(creatorName)}</h1>
          <div class="chips">
            <span class="chip hot">${allArtists.length} artist${allArtists.length === 1 ? "" : "s"}</span>
            <span class="chip">${totalReleases} release${totalReleases === 1 ? "" : "s"}</span>
            <span class="chip" title="${esc(pk)}">key ${esc(pk.slice(0, 8))}…</span>
            ${isMaintainer(pk) ? `<span class="chip" style="background:#00a8ff; color:#fff; font-weight:700;" title="FreeTunes Creator & Maintainer">Maintainer</span>` : ""}
            ${isModerator(pk) && !isMaintainer(pk) ? `<span class="chip" style="background:#00a878; color:#fff; font-weight:700;" title="FreeTunes Moderator">Moderator</span>` : ""}
            ${yours ? `<span class="chip hot">you</span>` : ""}
            ${yours ? `<button type="button" class="btn small" id="edit-creator-btn" style="margin-left:6px;">Edit Creator Name</button>` : ""}
          </div>
        </div>
      </div>
    </div>

    ${yours ? `
      <div class="card profile-editor-card" id="creator-editor" hidden style="margin: 16px 0;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <h3 style="margin:0;">Edit Creator / Publisher Name</h3>
          <button type="button" class="btn small" id="creator-close-btn">✕</button>
        </div>
        <p class="muted"><small>Choose a public name for your creator account (shown on this hub, in Radica, and when publishing music).</small></p>

        <label class="field">
          <span>Creator Name</span>
          <input id="creator-name-input" maxlength="80" value="${esc(creatorName === personaName(pk) ? "" : creatorName)}" placeholder="e.g. Scobru, Blue Records, etc." />
        </label>

        <div class="actions">
          <button type="button" class="btn primary" id="creator-save-btn">Save Creator Name</button>
          <button type="button" class="btn" id="creator-cancel-btn">Cancel</button>
          <span id="creator-msg" class="muted"></span>
        </div>
      </div>
    ` : ""}

    <h2 id="creator-artists-heading">Artists managed by ${esc(creatorName)}</h2>
    <div class="artists-grid">
      ${allArtists.map((aName) => {
        const aRows = rows.filter(([, e]) => e.artist.trim().toLowerCase() === aName.toLowerCase());
        const aUnlisted = unlisted.filter((r) => r.artist.trim().toLowerCase() === aName.toLowerCase());
        const count = aRows.length + aUnlisted.length;
        const prof = artistProfiles.get(aName.toLowerCase());
        const aAvatar = prof?.avatar || aRows[0]?.[1].cover || aUnlisted[0]?.cover;
        return `
          <a class="artist-card card" href="#/a/${esc(pk)}/${encodeURIComponent(aName)}">
            <div class="artist-card-top">
              <div class="artist-avatar" style="--h:${hueOf(pk + aName)}">
                ${aAvatar ? `<img data-cover="${esc(aAvatar)}" alt="" />` : ""}
                <span>${esc((aName.trim()[0] ?? "A").toUpperCase())}</span>
              </div>
              <div class="artist-card-info">
                <h3 class="artist-card-name">${esc(aName)}</h3>
                <div class="chips">
                  <span class="chip hot">${count} release${count === 1 ? "" : "s"}</span>
                </div>
              </div>
            </div>
            ${aRows.length ? `
              <div class="artist-card-disco">
                ${aRows.slice(0, 4).map(([id, r]) => `
                  <div class="artist-disco-thumb" title="${esc(r.title)}">
                    ${art(id, r.title, r.cover, "mini-art")}
                  </div>
                `).join("")}
              </div>
            ` : ""}
          </a>`;
      }).join("")}
    </div>

    <h2>All Releases</h2>
    <div class="search-tabs" id="creator-tabs" style="margin-top:12px;">
      <button type="button" class="search-tab on" data-filter="all">All releases <span class="tab-count">(${totalReleases})</span></button>
      ${allArtists.map((aName) => {
        const aRows = rows.filter(([, e]) => e.artist.trim().toLowerCase() === aName.toLowerCase());
        const aUnlisted = unlisted.filter((r) => r.artist.trim().toLowerCase() === aName.toLowerCase());
        const count = aRows.length + aUnlisted.length;
        return `<button type="button" class="search-tab" data-filter="${esc(aName.toLowerCase())}">${esc(aName)} <span class="tab-count">(${count})</span></button>`;
      }).join("")}
    </div>

    <div class="grid" id="creator-rel-grid">
      ${rows.map(([id, e]) => card(`#/r/${id}.${e.params}`, id, e.title, e.artist, e.cover, ` · ${new Date(e.ts).toLocaleDateString()}`, `data-artist="${esc(e.artist.trim().toLowerCase())}"`)).join("")}
      ${unlisted.map((r) => card(r.hash, idOfHash(r.hash), r.title, r.artist, r.cover, " · not listed", `data-artist="${esc(r.artist.trim().toLowerCase())}"`)).join("")}
    </div>

    <div id="creator-labels"></div>

    <label class="field share" style="margin-top:24px;"><span>Link to share creator hub</span><input readonly value="${esc(pageUrl(`#/a/${pk}`))}" onfocus="this.select()" /></label>
  `;

  lazyCovers(app);
  void loadLabelNames().then((names) => {
    const own = Object.values(names).filter((c) => !c.removed && c.params.startsWith(pk)), box = app.querySelector<HTMLElement>("#creator-labels");
    if (!box || !own.length) return;
    box.innerHTML = `<h2>Labels</h2><div class="grid">${own.map(labelCard).join("")}</div>`;
    lazyCovers(box);
  }).catch(() => { /* registry unreachable: no labels section */ });

  if (yours) {
    const editBtn = app.querySelector<HTMLButtonElement>("#edit-creator-btn");
    const editor = app.querySelector<HTMLElement>("#creator-editor");
    const closeBtn = app.querySelector<HTMLButtonElement>("#creator-close-btn");
    const cancelBtn = app.querySelector<HTMLButtonElement>("#creator-cancel-btn");
    const saveBtn = app.querySelector<HTMLButtonElement>("#creator-save-btn");
    const msg = app.querySelector<HTMLElement>("#creator-msg")!;
    const nameInput = app.querySelector<HTMLInputElement>("#creator-name-input")!;

    const toggleEditor = (open: boolean) => {
      if (editor) editor.hidden = !open;
      if (editBtn) editBtn.hidden = open;
      if (open) nameInput?.focus();
    };

    if (editBtn) editBtn.onclick = () => toggleEditor(true);
    if (closeBtn) closeBtn.onclick = () => toggleEditor(false);
    if (cancelBtn) cancelBtn.onclick = () => toggleEditor(false);

    if (saveBtn) {
      saveBtn.onclick = async () => {
        const val = nameInput.value.trim();
        saveBtn.disabled = true;
        msg.textContent = "Saving...";
        try {
          await setCreatorName(val, pk);
          const displayName = val || personaName(pk);
          const headerName = app.querySelector<HTMLElement>("#creator-header-name");
          if (headerName) headerName.textContent = displayName;
          const avatarSpan = app.querySelector<HTMLElement>("#creator-header-avatar span");
          if (avatarSpan) avatarSpan.textContent = (displayName.trim()[0] ?? "C").toUpperCase();
          const heading = app.querySelector<HTMLElement>("#creator-artists-heading");
          if (heading) heading.textContent = `Artists managed by ${displayName}`;

          if (rows.length > 0 && val) {
            try {
              const [inst, entry] = rows[0];
              const rel = await loadRelease(inst, entry.params);
              if (rel && !rel.legacy && !rel.meta.deleted) {
                await updateRelease(inst, entry.params, {
                  ...rel.meta,
                  creator: val,
                }, rel.meta.ts);
              }
            } catch {}
          }

          msg.textContent = "Saved!";
          setTimeout(() => {
            toggleEditor(false);
            msg.textContent = "";
            saveBtn.disabled = false;
          }, 500);
        } catch (e) {
          msg.textContent = `Could not save: ${esc(String(e))}`;
          saveBtn.disabled = false;
        }
      };
    }
  }

  const tabs = app.querySelectorAll<HTMLButtonElement>("#creator-tabs .search-tab");
  const relCards = app.querySelectorAll<HTMLElement>("#creator-rel-grid .rel");
  tabs.forEach((tab) => {
    tab.onclick = () => {
      tabs.forEach((t) => t.classList.remove("on"));
      tab.classList.add("on");
      const filter = tab.dataset.filter || "all";
      relCards.forEach((c) => {
        if (filter === "all" || c.dataset.artist === filter) {
          c.hidden = false;
        } else {
          c.hidden = true;
        }
      });
    };
  });
}

async function renderSingleArtist(
  pk: string,
  artistName: string,
  rows: [string, DirEntry][],
  unlisted: Saved[],
  allArtists: string[],
  yours: boolean
) {
  const artistRows = rows.filter(([, e]) => e.artist.trim().toLowerCase() === artistName.toLowerCase());
  const artistUnlisted = unlisted.filter((r) => r.artist.trim().toLowerCase() === artistName.toLowerCase());
  const totalReleases = artistRows.length + artistUnlisted.length;

  let prof = await getArtistProfile(pk, artistName);
  let releaseWithProfile: Release | null = null;
  if (artistRows.length > 0) {
    try {
      releaseWithProfile = await loadRelease(artistRows[0][0], artistRows[0][1].params);
      if (releaseWithProfile.meta.artist_avatar || releaseWithProfile.meta.artist_bio || releaseWithProfile.meta.artist_support) {
        prof = await saveArtistProfile(pk, artistName, {
          avatar: prof?.avatar || releaseWithProfile.meta.artist_avatar,
          bio: prof?.bio || releaseWithProfile.meta.artist_bio,
          support: prof?.support || releaseWithProfile.meta.artist_support,
          name: prof?.name || artistName,
        });
      }
    } catch {}
  }

  const name = prof?.name || artistName;
  const avatarAddr = prof?.avatar || artistRows[0]?.[1].cover || artistUnlisted[0]?.cover;
  const bio = prof?.bio || "";
  const support = prof?.support || "";
  let avatarFile: File | undefined;
  let removeAvatar = false;

  const otherArtists = allArtists.filter((a) => a.toLowerCase() !== artistName.toLowerCase());
  const creatorDisp = (await getCreatorName(pk)) || releaseWithProfile?.meta?.creator || `${personaName(pk).slice(0, 8)}…`;

  app.innerHTML = `
    <p><a href="#/artists">← All artists</a></p>
    <div class="bc-section-header">
      <div style="display:flex; align-items:center; gap:18px;">
        <div class="artist-avatar" id="artist-header-avatar" style="--h:${hueOf(pk + name)}; width:80px; height:80px; font-size:2rem;">
          ${avatarAddr ? `<img data-cover="${esc(avatarAddr)}" alt="" />` : ""}
          <span>${esc((name.trim()[0] ?? "A").toUpperCase())}</span>
        </div>
        <div>
          <p class="eyebrow" style="margin-bottom:2px;">Artist</p>
          <h1 style="margin-bottom:4px;" id="artist-header-name">${esc(name)}</h1>
          <div class="chips">
            <span class="chip hot">${totalReleases} release${totalReleases === 1 ? "" : "s"}</span>
            <a class="chip" href="#/a/${esc(pk)}" title="Publisher key: ${esc(pk)}">Creator ${esc(creatorDisp)}</a>
            ${isMaintainer(pk) ? `<span class="chip" style="background:#00a8ff; color:#fff; font-weight:700;" title="FreeTunes Creator & Maintainer">Maintainer</span>` : ""}
            ${isModerator(pk) && !isMaintainer(pk) ? `<span class="chip" style="background:#00a878; color:#fff; font-weight:700;" title="FreeTunes Moderator">Moderator</span>` : ""}
            ${yours ? `<span class="chip hot">you</span>` : ""}
            ${yours ? `<button type="button" class="btn small" id="edit-profile-btn" style="margin-left:6px;">Edit Profile</button>` : ""}
            <button type="button" class="btn small" id="follow-btn" style="margin-left:6px;">Follow</button>
          </div>
        </div>
      </div>
    </div>

    ${otherArtists.length > 0 ? `
      <div class="creator-other-artists" style="margin:12px 0 18px; padding:10px 14px; background:var(--surface-2); border-radius:8px; border:1px solid var(--line); font-size:0.88rem; display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
        <span class="muted">Other projects by this creator:</span>
        ${otherArtists.map((oa) => `
          <a class="chip" href="#/a/${esc(pk)}/${encodeURIComponent(oa)}" style="margin:0;"><b>${esc(oa)}</b></a>
        `).join("")}
        <a href="#/a/${esc(pk)}" style="margin-left:auto; color:var(--accent); font-weight:600; text-decoration:none;">View creator hub →</a>
      </div>
    ` : ""}

    ${yours ? `
      <div class="card profile-editor-card" id="profile-editor" hidden>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <h3 style="margin:0;">Edit Artist Profile for ${esc(name)}</h3>
          <button type="button" class="btn small" id="prof-close-btn">✕</button>
        </div>
        <p class="muted"><small>Customize the public avatar and bio for this specific artist project.</small></p>

        <div class="profile-avatar-pick">
          <div id="prof-avatar-prev" class="artist-avatar" style="--h:${hueOf(pk + name)}; width:74px; height:74px; font-size:1.8rem;">
            ${avatarAddr ? `<img data-cover="${esc(avatarAddr)}" class="on" alt="" />` : ""}
            <span>${esc((name.trim()[0] ?? "A").toUpperCase())}</span>
          </div>
          <div>
            <label class="btn small" style="cursor:pointer; display:inline-flex;">
              Choose new avatar image
              <input type="file" id="prof-avatar-file" accept="image/*" style="display:none;" />
            </label>
            ${avatarAddr ? `<button type="button" class="btn small danger" id="prof-avatar-remove" style="margin-left:8px;">Reset avatar</button>` : ""}
            <p class="muted" style="margin-top:6px;"><small>Square photo or artwork. Automatically resized to 600 px.</small></p>
          </div>
        </div>

        <label class="field">
          <span>Artist Name</span>
          <input id="prof-name" maxlength="80" value="${esc(name)}" placeholder="Your artist or band name" />
        </label>

        <label class="field">
          <span>Artist Bio & Info</span>
          <textarea id="prof-bio" rows="4" maxlength="2000" placeholder="Write about yourself, musical background, influences, social links, location...">${esc(bio)}</textarea>
        </label>

        <label class="field">
          <span>Support / Donations</span>
          <textarea id="prof-support" rows="3" maxlength="1000" placeholder="One per line: https://ko-fi.com/you, BTC: bc1..., ETH: 0x...">${esc(support)}</textarea>
        </label>

        <div class="actions">
          <button type="button" class="btn primary" id="prof-save-btn">Save profile</button>
          <button type="button" class="btn" id="prof-cancel-btn">Cancel</button>
          <span id="prof-msg" class="muted"></span>
        </div>
      </div>
    ` : ""}

    ${bio ? `
      <div class="card bc-artist-bio">
        <h3 class="bc-subhead" style="margin-top:0;">About ${esc(name)}</h3>
        <p>${esc(bio)}</p>
      </div>
    ` : ""}

    ${support ? `
      <div class="card">
        <h3 class="bc-subhead" style="margin-top:0;">Support ${esc(name)}</h3>
        ${supportHtml(support)}
      </div>
    ` : ""}

    <h2>Releases</h2>
    ${totalReleases ? `
      <div class="grid">
        ${artistRows.map(([id, e]) => card(`#/r/${id}.${e.params}`, id, e.title, e.artist, e.cover, ` · ${new Date(e.ts).toLocaleDateString()}`)).join("")}
        ${artistUnlisted.map((r) => card(r.hash, idOfHash(r.hash), r.title, r.artist, r.cover, " · not listed")).join("")}
      </div>
    ` : `<div class="empty">No releases listed in the directory for this artist.</div>`}

    <label class="field share"><span>Link to share</span><input readonly value="${esc(pageUrl(`#/a/${pk}/${encodeURIComponent(name)}`))}" onfocus="this.select()" /></label>
    <p class="notice">Releases listed in the public directory appear here. This artist is published by key <code>${esc(pk.slice(0, 16))}…</code></p>
  `;

  lazyCovers(app);
  const followKey = `${pk}/${artistName.toLowerCase()}`, followBtn = $<HTMLButtonElement>("#follow-btn");
  const showFollow = (on: boolean) => (followBtn.textContent = on ? "Following ✓" : "Follow");
  void getLib().then((l) => showFollow(l.follows.includes(followKey)));
  followBtn.onclick = () => void saveLib((l) => showFollow(toggle(l.follows, followKey)));

  if (yours) {
    const editBtn = $<HTMLButtonElement>("#edit-profile-btn");
    const editor = $<HTMLElement>("#profile-editor");
    const closeBtn = $<HTMLButtonElement>("#prof-close-btn");
    const cancelBtn = $<HTMLButtonElement>("#prof-cancel-btn");
    const saveBtn = $<HTMLButtonElement>("#prof-save-btn");
    const fileInput = $<HTMLInputElement>("#prof-avatar-file");
    const removeBtn = app.querySelector<HTMLButtonElement>("#prof-avatar-remove");
    const prevBox = $("#prof-avatar-prev");
    const msg = $("#prof-msg");

    const toggleEditor = () => {
      editor.hidden = !editor.hidden;
      if (!editor.hidden) editor.scrollIntoView({ behavior: "smooth", block: "center" });
    };
    editBtn.onclick = toggleEditor;
    closeBtn.onclick = () => (editor.hidden = true);
    cancelBtn.onclick = () => (editor.hidden = true);

    fileInput.onchange = (e) => {
      avatarFile = (e.target as HTMLInputElement).files?.[0];
      if (avatarFile) {
        removeAvatar = false;
        prevBox.innerHTML = `<img src="${URL.createObjectURL(avatarFile)}" class="on" alt="" style="width:100%; height:100%; object-fit:cover; border-radius:50%;" />`;
      }
    };

    if (removeBtn) {
      removeBtn.onclick = () => {
        removeAvatar = true;
        avatarFile = undefined;
        prevBox.innerHTML = `<span>${esc((name.trim()[0] ?? "A").toUpperCase())}</span>`;
      };
    }

    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      msg.textContent = "Saving...";
      try {
        let newAvatarAddr = removeAvatar ? undefined : prof?.avatar;
        if (avatarFile) {
          msg.textContent = "Uploading avatar to Freenet...";
          const bytes = await makeCover(avatarFile);
          newAvatarAddr = await putChunk(bytes);
          await flushKnown();
        }

        const newName = $<HTMLInputElement>("#prof-name").value.trim() || name;
        const newBio = $<HTMLTextAreaElement>("#prof-bio").value.trim();
        const newSupport = $<HTMLTextAreaElement>("#prof-support").value.trim();

        await saveArtistProfile(pk, newName, { avatar: newAvatarAddr, bio: newBio, support: newSupport, name: newName });
        await addMyArtist(newName);

        // Sync to latest release of this artist if available
        if (artistRows.length > 0) {
          msg.textContent = "Updating release with profile...";
          try {
            const [inst, entry] = artistRows[0];
            const rel = releaseWithProfile || await loadRelease(inst, entry.params);
            if (rel && !rel.legacy && !rel.meta.deleted) {
              await updateRelease(inst, entry.params, {
                ...rel.meta,
                artist: newName,
                artist_avatar: newAvatarAddr,
                artist_bio: newBio,
                artist_support: newSupport || undefined,
              }, rel.meta.ts);
              if (entry && !entry.removed) {
                msg.textContent = "Updating directory...";
                await listRelease(inst, entry.params, rel.meta.title, newName, rel.meta.cover?.addr ?? "");
              }
            }
          } catch (e) {
            console.warn("Could not sync profile to release:", e);
          }
        }

        msg.textContent = "Profile saved!";
        setTimeout(() => void artistPage(pk, newName), 500);
      } catch (e) {
        msg.textContent = `Error: ${e}`;
        saveBtn.disabled = false;
      }
    };
  }
}

// ---------------- publish / edit ----------------
type Item = { kind: "old"; title: string; chunks: ChunkRef[]; size: number; fec?: TrackMeta["fec"]; orig?: TrackMeta["orig"]; peaks?: string }
  | { kind: "new"; title: string; file: File; orig?: File; peaks?: string };
const sizeOf = (it: Item) => (it.kind === "old" ? it.size : it.file.size + (it.orig?.size ?? 0));

async function editPage(instance: string, params: string) {
  app.innerHTML = `<p class="muted">Loading...</p>`;
  try {
    const rel = await loadRelease(instance, params);
    const me = await peekIdentity();
    if (me?.pk !== params.slice(0, 64)) return void (app.innerHTML = `<div class="gone"><h1>Not your release</h1><p class="muted">Only the artist who published it can edit it, signed in with the same Viso persona.</p><a class="btn" href="#/r/${esc(instance)}.${esc(params)}">Back to the release</a></div>`);
    if (rel.meta.deleted) return void (app.innerHTML = `<div class="gone"><h1>Release removed</h1><a class="btn" href="#/">Back</a></div>`);
    if (rel.legacy) return void (app.innerHTML = `<div class="gone"><h1>Cannot edit this release</h1><p class="muted">It was published with an older version of FreeTunes, before editing existed. Publish it again to get a release you can edit.</p><a class="btn" href="#/r/${esc(instance)}.${esc(params)}">Back to the release</a></div>`);
    return releaseForm(rel);
  } catch (e) { app.innerHTML = `<p class="err">Could not load the release: ${esc(String(e))}</p>`; }
}

/** The form to publish a new release, or (with `existing`) to edit one you own. */
async function releaseForm(existing?: Release) {
  const me = await peekIdentity();
  const myArtists = me ? await getMyArtists() : [];
  const edit = !!existing, m = existing?.meta;
  const items: Item[] = (m?.tracks ?? []).map((t) => ({ kind: "old", title: t.title, chunks: t.chunks, fec: t.fec, orig: t.orig, peaks: t.peaks, size: [...t.chunks, ...(t.orig?.chunks ?? [])].reduce((n, c) => n + c.n, 0) }));
  let coverFile: File | undefined, removeCover = false;
  const back = edit ? `#/r/${existing.instance}.${existing.params}` : "#/";

  app.innerHTML = `
    <p><a href="${esc(back)}">← Back</a></p>
    <h1>${edit ? "Edit release" : "Publish a release"}</h1>
    <p class="notice"><b>Experiment.</b> FreeTunes is unfinished and may lose data. Publish only music you have the right to publish.
      ${edit ? "Changes replace what listeners see, but audio you already published stays on Freenet while nodes host it." : "Everything you publish is public and permanent: Freenet has no global delete."}</p>

    <div class="card">
      <h2>Details</h2>
      <div class="cols">
        <div>
          <label class="field">
            <span>Artist</span>
            <input id="artist" list="my-artists-list" placeholder="Artist or band name" maxlength="80" value="${esc(m?.artist ?? "")}" autocomplete="off" />
            <datalist id="my-artists-list">
              ${myArtists.map((a) => `<option value="${esc(a)}">`).join("")}
            </datalist>
          </label>
          ${!edit && myArtists.length > 0 ? `
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-top:-6px; margin-bottom:12px;">
              <small class="muted">Your artists:</small>
              ${myArtists.map((a) => `
                <button type="button" class="btn small artist-quick-pick" data-name="${esc(a)}" style="padding:2px 8px; font-size:0.78rem;">${esc(a)}</button>
              `).join("")}
            </div>
          ` : ""}
        </div>
        <label class="field"><span>Title</span><input id="title" placeholder="Release title" maxlength="120" value="${esc(m?.title ?? "")}" /></label>
      </div>
      <label class="field"><span>About this release (optional)</span>
        <textarea id="about" rows="4" maxlength="2000" placeholder="Credits, recording notes, where to find more, licence details...">${esc(m?.about ?? "")}</textarea></label>
      <label class="field"><span>Licence</span>
        <select id="license">${Object.entries(LICENSES).map(([k, v]) => `<option value="${k}" ${k === (m?.license ?? "own") ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
    </div>

    <div class="card">
      <h2>Cover</h2>
      <div class="cover-pick">
        <div id="prev">${art(existing?.instance ?? "new", m?.title || "♪", m?.cover?.addr)}</div>
        <div>
          <input id="cover" type="file" accept="image/*" />
          ${m?.cover ? `<label class="check"><input id="nocover" type="checkbox" />Remove the cover</label>` : ""}
          <p class="muted"><small>Resized to 600 px in your browser. Optional.</small></p>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Tracks</h2>
      <p class="muted"><small>MP3 (MPEG-1 Layer III) or WAV files; WAV is converted to MP3 in your browser. Up to ${MAX_TRACKS} tracks, ${MAX_TRACK_BYTES / 1048576} MB each.</small></p>
      <ol id="tracklist"></ol>
      <label class="drop" id="drop"><input id="files" type="file" accept=".mp3,audio/mpeg,.wav,audio/wav,audio/x-wav,.zip,application/zip" multiple />
        <b>Drop MP3 or WAV files, or a ZIP of them, here</b><br /><small>or click to choose</small></label>
      ${edit ? "" : `<p class="muted"><small>No recording? <a href="#/create">Create a track with your AI assistant</a>.</small></p>`}
      <label class="field"><span>Or import a ZIP from a link <small class="muted">(TuneCamp's "Export to FreeTunes" link, or any direct ZIP link)</small></span><input id="zipurl" type="url" placeholder="https://..." spellcheck="false" /></label>
      <div class="actions"><button id="zipgo" type="button">Import</button></div>
    </div>

    <label class="check"><input id="rights" type="checkbox" />${esc(RIGHTS_TEXT)}</label>
    <label class="check" id="list-row"><input id="list" type="checkbox" checked /><span id="list-label">${edit ? "Update the public directory entry" : "List in the public directory (the title, artist and cover become discoverable)"}</span></label>
    <div class="actions"><button id="go" type="button" class="primary">${edit ? "Save changes" : "Publish"}</button><span id="msg" class="muted"></span></div>
    <progress id="bar" max="100" value="0" hidden></progress>`;

  if (!edit && myArtists.length && !$<HTMLInputElement>("#artist").value) {
    const saved = await storeGet("artist");
    $<HTMLInputElement>("#artist").value = saved || myArtists[0];
  }
  app.querySelectorAll<HTMLButtonElement>(".artist-quick-pick").forEach((btn) => {
    btn.onclick = () => {
      const inp = $<HTMLInputElement>("#artist");
      if (inp && btn.dataset.name) inp.value = btn.dataset.name;
    };
  });
  if (existing) {
    void loadDirectory().then((d) => {
      const e = d.entries[existing.instance];
      const lbl = $<HTMLElement>("#list-label");
      if (lbl) {
        lbl.textContent = (e && !e.removed)
          ? "Update the public directory entry"
          : "List in the public directory (the title, artist and cover become discoverable)";
      }
    }).catch(() => {});
  }
  lazyCovers($("#prev"));

  const drawTracks = () => {
    $("#tracklist").innerHTML = items.map((t, i) => `
      <li><span class="n">${i + 1}</span><input data-i="${i}" value="${esc(t.title)}" maxlength="120" aria-label="Track ${i + 1} title" />
        <small class="tag">${(sizeOf(t) / 1048576).toFixed(1)} MB${t.kind === "new" ? " · new" : ""}</small>
        <button data-up="${i}" type="button" aria-label="Move up" ${i === 0 ? "disabled" : ""}>↑</button>
        <button data-down="${i}" type="button" aria-label="Move down" ${i === items.length - 1 ? "disabled" : ""}>↓</button>
        <button data-del="${i}" type="button" aria-label="Remove track">✕</button></li>`).join("");
    app.querySelectorAll<HTMLInputElement>("#tracklist input").forEach((inp) => (inp.oninput = () => (items[+inp.dataset.i!].title = inp.value)));
    const move = (i: number, d: number) => { [items[i], items[i + d]] = [items[i + d], items[i]]; drawTracks(); };
    app.querySelectorAll<HTMLButtonElement>("#tracklist button").forEach((b) => (b.onclick = () => {
      if (b.dataset.up) move(+b.dataset.up, -1);
      else if (b.dataset.down) move(+b.dataset.down, 1);
      else { items.splice(+b.dataset.del!, 1); drawTracks(); }
    }));
  };
  drawTracks();

  const addFiles = async (picked: File[]) => {
    const msg = $("#msg");
    const added: { item: Item; track?: number }[] = [];
    const files: File[] = [];
    for (const f of picked) {
      if (!/\.zip$/i.test(f.name) && !/zip/.test(f.type)) { files.push(f); continue; }
      msg.textContent = `Unpacking "${f.name}"...`;
      try { files.push(...(await unzip(new Uint8Array(await f.arrayBuffer())))); }
      catch (e) { msg.textContent = `Could not read "${f.name}": ${(e as Error).message}`; return; }
    }
    // A cover image in the archive (TuneCamp's cover.*, Bandcamp's cover.jpg) unless the release already has one.
    const img = files.find((f) => /^(cover|folder|front)\.(jpe?g|png|webp)$/i.test(f.name));
    if (img && !coverFile && !m?.cover) {
      coverFile = new File([img], img.name, { type: /png$/i.test(img.name) ? "image/png" : /webp$/i.test(img.name) ? "image/webp" : "image/jpeg" });
      $("#prev").innerHTML = `<div class="art loaded"><img class="on" src="${URL.createObjectURL(coverFile)}" alt="" /></div>`;
    }
    for (const f of files) {
      const mp3 = /\.mp3$/i.test(f.name) || f.type === "audio/mpeg";
      if (!mp3 && !/\.wav$/i.test(f.name) && !/^audio\/(x-)?wav$/.test(f.type)) continue;
      msg.textContent = `Reading "${f.name}"...`;
      const tags = readTags(new Uint8Array(await f.arrayBuffer()));
      const title = tags.title || f.name.replace(/\.[^.]+$/, "");
      // Fill empty release fields from the first tagged file.
      const artistIn = $<HTMLInputElement>("#artist"), titleIn = $<HTMLInputElement>("#title");
      if (tags.artist && !artistIn.value.trim()) artistIn.value = tags.artist;
      if (tags.album && !titleIn.value.trim()) titleIn.value = tags.album;
      if (tags.cover && !coverFile && !m?.cover) {
        coverFile = new File([tags.cover.data as BlobPart], "cover", { type: tags.cover.mime });
        $("#prev").innerHTML = `<div class="art loaded"><img class="on" src="${URL.createObjectURL(coverFile)}" alt="" /></div>`;
      }
      try {
        const buf = await decodeAudio(f);
        const peaks = peaksOf([...Array(buf.numberOfChannels)].map((_, c) => buf.getChannelData(c)));
        if (!mp3) msg.textContent = `Converting "${f.name}" to MP3...`;
        added.push({ item: { kind: "new", file: mp3 ? f : await toMp3(buf, f.name), title, peaks, orig: mp3 ? undefined : f }, track: tags.track });
      } catch (e) {
        if (mp3) added.push({ item: { kind: "new", file: f, title }, track: tags.track }); // no waveform; splitMp3 still checks it at publish
        else { msg.textContent = `Could not convert "${f.name}": ${(e as Error).message}`; continue; }
      }
      msg.textContent = "";
    }
    // Album order from the tags' track numbers; untagged files keep their order at the end.
    added.sort((a, b) => (a.track ?? 1e9) - (b.track ?? 1e9)).forEach((a) => items.push(a.item));
    drawTracks();
  };
  if (!edit && createdTrack) { void addFiles([createdTrack]); createdTrack = undefined; }
  $<HTMLInputElement>("#files").onchange = (e) => { addFiles(Array.from((e.target as HTMLInputElement).files ?? [])); (e.target as HTMLInputElement).value = ""; };
  $("#zipgo").onclick = async () => {
    const url = $<HTMLInputElement>("#zipurl").value.trim();
    if (!url) return;
    $("#msg").textContent = "Downloading...";
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`the server answered ${r.status}`);
      await addFiles([new File([await r.blob()], "import.zip")]);
    } catch (e) {
      $("#msg").textContent = `Could not download it (${(e as Error).message}). Open the link in a new tab to save the ZIP, then drop it here.`;
    }
  };
  const drop = $("#drop");
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove("over"); addFiles(Array.from(e.dataTransfer?.files ?? [])); };

  $<HTMLInputElement>("#cover").onchange = (e) => {
    coverFile = (e.target as HTMLInputElement).files?.[0];
    if (coverFile) $("#prev").innerHTML = `<div class="art loaded"><img class="on" src="${URL.createObjectURL(coverFile)}" alt="" /></div>`;
  };
  const noCover = app.querySelector<HTMLInputElement>("#nocover");
  if (noCover) noCover.onchange = () => (removeCover = noCover.checked);

  $("#go").onclick = async () => {
    const msg = $("#msg"), bar = $<HTMLProgressElement>("#bar"), go = $<HTMLButtonElement>("#go");
    const artist = $<HTMLInputElement>("#artist").value.trim(), title = $<HTMLInputElement>("#title").value.trim();
    const license = $<HTMLSelectElement>("#license").value;
    const fresh = items.filter((t): t is Extract<Item, { kind: "new" }> => t.kind === "new");
    const problem =
      !artist || !title ? "Artist name and release title are required."
      : !items.length ? "Add at least one track."
      : items.length > MAX_TRACKS ? `At most ${MAX_TRACKS} tracks.`
      : items.some((t) => !t.title.trim()) ? "Every track needs a title."
      : fresh.some((t) => t.file.size > MAX_TRACK_BYTES) ? `A track is larger than ${MAX_TRACK_BYTES / 1048576} MB.`
      : items.reduce((n, t) => n + sizeOf(t), 0) > MAX_RELEASE_BYTES ? `The release is larger than ${MAX_RELEASE_BYTES / 1048576} MB.`
      : !$<HTMLInputElement>("#rights").checked ? "Please confirm that you have the right to publish this music."
      : "";
    if (problem) return void (msg.textContent = problem);
    go.disabled = true;
    bar.hidden = false;
    try {
      msg.textContent = "Preparing files...";
      const prepared = new Map<Item, Mp3Piece[]>();
      for (const t of fresh) {
        const pieces = splitMp3(new Uint8Array(await t.file.arrayBuffer()), CHUNK_BYTES);
        if (!pieces) throw new Error(`"${t.file.name}" is not an MPEG-1 Layer III MP3.`);
        prepared.set(t, pieces);
      }
      const coverBytes = coverFile ? await makeCover(coverFile) : undefined;
      const origParts = (f?: File) => (f ? Math.ceil(f.size / CHUNK_BYTES) : 0);
      const total = [...prepared.values()].reduce((n, p) => n + p.length, 0) + fresh.reduce((n, t) => n + origParts(t.orig), 0) + (coverBytes ? 1 : 0);
      let done = 0;
      const tick = () => { bar.value = total ? (++done / total) * 100 : 100; msg.textContent = `Publishing... ${done}/${total}`; };

      const cover = coverBytes ? { addr: await putChunk(coverBytes), n: coverBytes.length } : removeCover ? undefined : m?.cover;
      if (coverBytes) tick();
      const tracks: TrackMeta[] = [];
      for (const it of items) {
        if (it.kind === "old") { tracks.push({ title: it.title.trim(), chunks: it.chunks, fec: it.fec, orig: it.orig, peaks: it.peaks }); continue; }
        const pieces = prepared.get(it)!;
        const chunks: ChunkRef[] = [];
        for (const piece of pieces) { chunks.push({ a: await putChunk(piece.data), ms: piece.ms, n: piece.data.length, is_parity: false }); tick(); }

        // Generate Reed-Solomon parity shards via freenet-blob for fault tolerance
        let fecMeta: TrackMeta["fec"];
        try {
          const totalBytes = pieces.reduce((n, p) => n + p.data.length, 0);
          const fullAudio = new Uint8Array(totalBytes);
          let offset = 0;
          for (const p of pieces) { fullAudio.set(p.data, offset); offset += p.data.length; }

          const fecRes = encodeFEC(fullAudio, { shardSize: pieces[0].data.length });
          for (let pIdx = 0; pIdx < fecRes.m; pIdx++) {
            const parityData = fecRes.shards[fecRes.k + pIdx].data;
            chunks.push({ a: await putChunk(parityData), ms: 1, n: parityData.length, is_parity: true }); // the release contract refuses ms 0
          }
          fecMeta = {
            k: fecRes.k,
            m: fecRes.m,
            total: fecRes.totalShards,
            shard_size: fecRes.shardSize,
            original_size: fecRes.originalSize,
          };
        } catch (e) {
          console.warn("FEC parity generation failed, track will use standard linear chunks:", e);
        }

        let orig: TrackMeta["orig"];
        if (it.orig) {
          const bytes = new Uint8Array(await it.orig.arrayBuffer());
          orig = { chunks: [], mime: it.orig.type || "audio/wav" };
          for (let o = 0; o < bytes.length; o += CHUNK_BYTES) {
            const part = bytes.subarray(o, o + CHUNK_BYTES);
            orig.chunks.push({ a: await putChunk(part), n: part.length }); tick();
          }
        }
        tracks.push({ title: it.title.trim(), chunks, fec: fecMeta, orig, peaks: it.peaks });
      }
      await flushKnown();
      const meId = await peekIdentity();
      const meProf = meId ? await getArtistProfile(meId.pk, artist) : null;
      const creatorName = meId ? (await getCreatorName(meId.pk)) : undefined;
      const meta = {
        title, artist, license, rights: true, cover, tracks,
        comments: m?.comments,
        about: $<HTMLTextAreaElement>("#about").value.trim().slice(0, 2000) || undefined,
        artist_avatar: m?.artist_avatar ?? meProf?.avatar,
        artist_bio: m?.artist_bio ?? meProf?.bio,
        artist_support: m?.artist_support ?? meProf?.support,
        creator: creatorName || undefined,
      };
      msg.textContent = edit ? "Saving..." : "Publishing the release...";
      let instance: string, params: string;
      if (existing) {
        await updateRelease(existing.instance, existing.params, meta, existing.meta.ts);
        ({ instance, params } = existing);
      } else ({ instance, params } = await publishRelease(meta));

      // Cache tracks immediately
      indexReleaseTracks(instance, params, { ...meta, ts: Date.now() });

      const hash = `#/r/${instance}.${params}`;
      await saveRelease({ title, artist, hash, cover: cover?.addr, creator: creatorName || undefined });
      await addMyArtist(artist);
      await storePut("artist", artist);
      if ($<HTMLInputElement>("#list")?.checked) {
        msg.textContent = "Updating the public directory (a few seconds of proof-of-work)...";
        try { await listRelease(instance, params, title.slice(0, 120), artist.slice(0, 80), cover?.addr ?? ""); }
        catch (e) { return void (msg.innerHTML = `Saved, but the directory update failed: ${esc(String(e))}. <a href="${esc(hash)}">Open the release</a>`); }
      }
      location.hash = hash;
    } catch (e) {
      void flushKnown();
      msg.textContent = `Error: ${e}`;
      go.disabled = false;
    }
  };
}

// ---------------- release page in Bandcamp style ----------------
/** `track`: a shared link to one track (its index), highlighted and ready to play; -1 for the whole release. */
async function releasePage(instance: string, params: string, track = -1) {
  app.innerHTML = `<p class="muted">Loading...</p>`;
  let rel: Release;
  try { rel = await loadRelease(instance, params); }
  catch (e) { return void (app.innerHTML = `<p class="err">Could not load the release: ${esc(String(e))}</p><p><a href="#/">← Back</a></p>`); }
  const m = rel.meta, hash = `#/r/${instance}.${params}`;
  document.body.style.setProperty("--h", String(hueOf(instance))); // tints the page behind the release box
  indexReleaseTracks(instance, params, m);
  void watchRelease(instance).catch(() => {});

  if (m.deleted) {
    void forgetRelease(hash);
    return void (app.innerHTML = `<div class="gone"><h1>Release removed</h1><p class="muted">The artist took this release down.</p><a class="btn" href="#/">Back to Explore</a></div>`);
  }
  const total = m.tracks.reduce((n, t) => n + t.chunks.reduce((s, c) => s + c.ms, 0), 0);
  const initialTrackIdx = track >= 0 && track < m.tracks.length ? track : 0;
  const initialTrack = m.tracks[initialTrackIdx];
  const relCreator = m.creator || (await getCreatorName(params.slice(0, 64))) || `${personaName(params.slice(0, 64)).slice(0, 8)}…`;

  app.innerHTML = `
    <p><a href="#/">← All releases</a></p>
    <div class="bc-album-page" style="--h:${hueOf(instance)}">
      <!-- MAIN / LEFT COLUMN -->
      <div class="bc-main">
        <div class="bc-album-header">
          <h1 class="bc-title">${esc(m.title)}</h1>
          <p class="bc-by">by <a href="#/a/${esc(params.slice(0, 64))}/${encodeURIComponent(m.artist)}"><b>${esc(m.artist)}</b></a></p>
        </div>

        <!-- BANDCAMP EMBEDDED PLAYER -->
        <div class="bc-player">
          <div class="bc-player-row">
            <button type="button" class="bc-big-play" id="big-play" aria-label="Play or pause release">
              ${ICON_PLAY}${ICON_PAUSE}
            </button>
            <div class="bc-player-details">
              <div class="bc-track-line">
                <span class="bc-now-title" id="now-title">${esc(initialTrack?.title ?? m.title)}</span>
                <span class="bc-now-time" id="now-time">0:00 / ${fmtTime(initialTrack ? initialTrack.chunks.reduce((s, c) => s + c.ms, 0) : total)}</span>
              </div>
              <div class="bc-seeker-wrap" id="seek-wrap">
                <svg class="wave" viewBox="0 0 200 64" preserveAspectRatio="none" aria-hidden="true"><path class="all" /><path class="done" /></svg>
                <input type="range" class="bc-seeker" id="bc-seeker" min="0" max="100" value="0" step="0.1" aria-label="Seek track" />
              </div>
              <div id="status" class="bc-status muted"></div>
            </div>
          </div>
          <audio id="player" preload="none"></audio>
        </div>

        <!-- METADATA & BADGES -->
        <div class="bc-meta-bar">
          <span class="chip hot">${esc(LICENSES[m.license] ?? m.license)}</span>
          <span class="chip">${m.tracks.length} track${m.tracks.length === 1 ? "" : "s"}</span>
          <span class="chip">${fmtTime(total)}</span>
          <span class="chip">${new Date(m.ts).toLocaleDateString()}</span>
          <button type="button" class="chip" id="save-rel">♡ Save</button>
          <button type="button" class="chip" id="add-label" title="Add this release to one of your labels">+ Label</button>
        </div>
        <div id="addto" class="card" hidden></div>

        <div id="changed" class="notice" hidden>The artist updated this release. <a href="#" id="refresh">Refresh</a></div>

        <!-- TRACKLIST -->
        <div class="bc-tracklist-wrap">
          <h3 class="bc-subhead">Tracks</h3>
          <ol class="tracks">${m.tracks.map((t, i) => `
            <li data-i="${i}">
              <button type="button" class="play" aria-label="Play ${esc(t.title)}">${ICON_PLAY}${ICON_PAUSE}</button>
              <span class="tnum">${i + 1}.</span>
              <span class="tt">${esc(t.title)}</span>
              <span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>
              <small class="muted">${fmtTime(t.chunks.reduce((s, c) => s + c.ms, 0))}</small>
              <button type="button" class="cbtn" data-c="${i}" aria-expanded="false" aria-label="Comments on ${esc(t.title)}">${ICON_CHAT}<span class="cn"></span></button>
              <button type="button" class="cbtn rbtn" data-r="${i}" aria-expanded="false" aria-label="Report ${esc(t.title)}" title="Report this track">${ICON_FLAG}<span class="rn"></span></button>
              <button type="button" class="cbtn lbtn" data-l="${i}" aria-label="Link to ${esc(t.title)}" title="Link to this track">${ICON_LINK}</button>
              <button type="button" class="cbtn" data-add="${i}" aria-label="Add ${esc(t.title)} to a playlist" title="Add to playlist">+</button>
              ${t.orig ? `<button type="button" class="cbtn" data-dl="${i}" aria-label="Download ${esc(t.title)} as WAV" title="Download WAV">WAV</button>` : ""}
              <div class="cpanel" hidden></div>
              <div class="rpanel" hidden></div>
            </li>`).join("")}
          </ol>
        </div>

        <!-- ABOUT / CREDITS -->
        ${m.about ? `
          <div class="bc-about-wrap">
            <h3 class="bc-subhead">About this release</h3>
            <div class="card about"><p>${esc(m.about)}</p></div>
          </div>` : ""}

        <div id="reports" class="notice" hidden></div>
      </div>

      <!-- RIGHT COLUMN: SIDEBAR -->
      <aside class="bc-sidebar">
        <div class="bc-art-container">
          ${art(instance, m.title, m.cover?.addr, "bc-cover-art")}
        </div>

        <div class="card bc-artist-card">
          <div class="bc-artist-header">
            <div class="bc-artist-avatar" style="--h:${hueOf(params.slice(0, 64) + m.artist)}">
              ${(m.artist_avatar) ? `<img data-cover="${esc(m.artist_avatar)}" alt="" />` : ""}
              <span>${esc((m.artist.trim()[0] ?? "A").toUpperCase())}</span>
            </div>
            <div>
              <p class="eyebrow" style="margin:0 0 2px;">Artist</p>
              <h4 class="bc-artist-name"><a href="#/a/${esc(params.slice(0, 64))}/${encodeURIComponent(m.artist)}">${esc(m.artist)}</a></h4>
            </div>
          </div>
          ${m.artist_bio ? `<p class="muted" style="font-size:0.84rem; margin:6px 0 2px; line-height:1.4;">${esc(m.artist_bio)}</p>` : "" }
          ${m.artist_support ? `<p class="eyebrow" style="margin:8px 0 2px;">Support</p>${supportHtml(m.artist_support)}` : ""}
          <div class="chips">
            <a class="chip" href="#/a/${esc(params.slice(0, 64))}" title="View creator hub for this publisher">Creator ${esc(relCreator)}</a>
            ${isMaintainer(params.slice(0, 64)) ? `<span class="chip" style="background:#00a8ff; color:#fff; font-weight:700;" title="FreeTunes Creator & Maintainer">Maintainer</span>` : ""}
            ${isModerator(params.slice(0, 64)) && !isMaintainer(params.slice(0, 64)) ? `<span class="chip" style="background:#00a878; color:#fff; font-weight:700;" title="FreeTunes Moderator">Moderator</span>` : ""}
          </div>

          <!-- DISCOGRAPHY PREVIEW -->
          <div id="bc-disco" class="bc-disco-section"></div>

          <!-- SHARE BOX -->
          <div class="bc-share-box">
            <label class="field share">
              <span id="share-what">Share this release</span>
              <div class="share-row">
                <input id="share" readonly value="${esc(pageUrl(hash))}" onfocus="this.select()" />
                <button type="button" class="btn small" id="copy-btn">Copy</button>
              </div>
            </label>
          </div>

          <!-- OWNER TOOLS -->
          <div id="owner" class="owner-tools"></div>
        </div>

        <div class="bc-report-link-wrap">
          <a href="#" id="report-release" class="muted small link">Report release</a>
          <div class="rpanel" id="rel-rpanel" hidden></div>
        </div>
      </aside>
    </div>
    <div id="confirm"></div>`;

  lazyCovers(app);

  // Load other releases by this artist into sidebar discography
  void loadDirectory().then((dir) => {
    const pk = params.slice(0, 64);
    const artistNorm = m.artist.trim().toLowerCase();
    const sameArtistReleases = Object.entries(dir.entries)
      .filter(([id, e]) => e.params.slice(0, 64) === pk && e.artist.trim().toLowerCase() === artistNorm && id !== instance && !e.removed)
      .sort(([, a], [, b]) => b.ts - a.ts);
    const otherProjects = Object.entries(dir.entries)
      .filter(([id, e]) => e.params.slice(0, 64) === pk && e.artist.trim().toLowerCase() !== artistNorm && !e.removed)
      .sort(([, a], [, b]) => b.ts - a.ts);

    const disco = $("#bc-disco");
    if (!disco) return;

    let discoHtml = "";
    if (sameArtistReleases.length) {
      discoHtml += `
        <div class="bc-disco-title">More by ${esc(m.artist)}</div>
        <div class="bc-disco-grid">
          ${sameArtistReleases.slice(0, 6).map(([id, e]) => `
            <a class="bc-disco-item" href="#/r/${id}.${e.params}" title="${esc(e.title)}">
              ${art(id, e.title, e.cover)}
              <small>${esc(e.title)}</small>
            </a>
          `).join("")}
        </div>`;
    }

    if (otherProjects.length) {
      const distinctOther = Array.from(new Set(otherProjects.map(([, e]) => e.artist.trim())));
      discoHtml += `
        <div class="bc-disco-title" style="margin-top:14px;">More from ${esc(m.creator || "this creator")}</div>
        <div class="chips" style="margin-top:6px;">
          ${distinctOther.slice(0, 3).map((a) => `
            <a class="chip" href="#/a/${esc(pk)}/${encodeURIComponent(a)}">${esc(a)}</a>
          `).join("")}
          <a class="chip" href="#/a/${esc(pk)}" title="Creator hub">All projects →</a>
        </div>`;
    }

    if (discoHtml) {
      disco.innerHTML = discoHtml;
      lazyCovers(disco);
    }
  }).catch(() => {});

  const audio = $<HTMLAudioElement>("#player");
  const status = $("#status");
  const bigPlay = $<HTMLButtonElement>("#big-play");
  const nowTitle = $("#now-title");
  const nowTime = $("#now-time");
  const seeker = $<HTMLInputElement>("#bc-seeker");
  const seekWrap = $("#seek-wrap"), wave = seekWrap.querySelector("svg")!;
  const playedTo = (pct: number) => wave.querySelector<SVGPathElement>(".done")!.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
  const streamer = new Streamer(audio);
  const rows = Array.from(app.querySelectorAll<HTMLLIElement>("ol.tracks li"));
  let current = -1;

  const start = (i: number) => {
    current = i;
    rows.forEach((li, k) => { li.classList.toggle("on", k === i); li.classList.remove("playing"); });
    const trackObj = m.tracks[i];
    nowTitle.textContent = trackObj.title;
    const durMs = trackObj.chunks.reduce((s, c) => s + c.ms, 0);
    nowTime.textContent = `0:00 / ${fmtTime(durMs)}`;
    seeker.value = "0";
    const d = trackObj.peaks ? wavePath(trackObj.peaks) : "";
    wave.querySelectorAll("path").forEach((p) => p.setAttribute("d", d));
    wave.setAttribute("viewBox", `0 0 ${trackObj.peaks?.length || 200} 64`);
    seekWrap.classList.toggle("has-wave", !!d);
    playedTo(0);
    status.textContent = "Buffering...";
    bigPlay.classList.add("playing");
    void streamer.play(trackObj.chunks, (d, n) => (status.textContent = d < n ? `Buffering ${d}/${n}` : ""), trackObj.fec).catch((e) => {
      status.textContent = `Playback failed: ${e}`;
      bigPlay.classList.remove("playing");
    });
  };

  const relKey = `${instance}.${params}`, saveBtn = $<HTMLButtonElement>("#save-rel"), addto = $("#addto");
  const showSaved = (on: boolean) => (saveBtn.textContent = on ? "♥ Saved" : "♡ Save");
  void getLib().then((l) => showSaved(l.saved.includes(relKey)));
  saveBtn.onclick = () => void saveLib((l) => showSaved(toggle(l.saved, relKey)));
  $<HTMLButtonElement>("#add-label").onclick = () => void openAddTo(addto, "label", { r: instance, p: params });
  app.querySelectorAll<HTMLButtonElement>("button[data-add]").forEach((b) => (b.onclick = () =>
    void openAddTo(addto, "playlist", { r: instance, p: params, t: +b.dataset.add! })));

  app.querySelectorAll<HTMLButtonElement>("button[data-dl]").forEach((b) => (b.onclick = async () => {
    const t = m.tracks[+b.dataset.dl!];
    b.disabled = true;
    try {
      const parts: Uint8Array[] = [];
      for (const c of t.orig!.chunks) { parts.push(await getChunk(c.a)); b.textContent = `${parts.length}/${t.orig!.chunks.length}`; }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob(parts as BlobPart[], { type: t.orig!.mime }));
      a.download = `${t.title}.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    } catch (e) { status.textContent = `Download failed: ${e}`; }
    b.textContent = "WAV"; b.disabled = false;
  }));

  rows.forEach((li, i) => ($<HTMLButtonElement>("button.play", li).onclick = () => {
    if (i === current) {
      if (audio.paused) void audio.play(); else audio.pause();
      return;
    }
    start(i);
  }));

  bigPlay.onclick = () => {
    if (current === -1) {
      start(initialTrackIdx);
    } else {
      if (audio.paused) void audio.play(); else audio.pause();
    }
  };

  // Seeker & time sync
  audio.ontimeupdate = () => {
    const cur = audio.currentTime || 0;
    const dur = audio.duration || (current >= 0 ? m.tracks[current].chunks.reduce((s, c) => s + c.ms, 0) / 1000 : 0);
    if (dur > 0 && !seeker.matches(":active")) {
      seeker.value = String((cur / dur) * 100);
      playedTo((cur / dur) * 100);
    }
    nowTime.textContent = `${fmtTime(cur * 1000)} / ${fmtTime(dur * 1000)}`;
  };

  seeker.oninput = () => {
    const dur = audio.duration || 0;
    if (dur > 0) audio.currentTime = (Number(seeker.value) / 100) * dur;
  };

  const shareTrack = (i: number) => {
    $("#share-what").textContent = `Link to “${m.tracks[i].title}”`;
    $<HTMLInputElement>("#share").value = pageUrl(`${hash}/${i}`);
  };
  rows.forEach((li, i) => ($<HTMLButtonElement>(".lbtn", li).onclick = () => {
    shareTrack(i);
    $<HTMLInputElement>("#share").focus();
  }));

  // Copy share link button
  const copyBtn = $<HTMLButtonElement>("#copy-btn");
  if (copyBtn) {
    copyBtn.onclick = () => {
      const shareVal = $<HTMLInputElement>("#share").value;
      void navigator.clipboard.writeText(shareVal).then(() => {
        copyBtn.textContent = "Copied!";
        setTimeout(() => (copyBtn.textContent = "Copy"), 2000);
      });
    };
  }

  if (track >= 0 && rows[track]) {
    rows[track].classList.add("on");
    rows[track].scrollIntoView({ block: "center" });
    status.textContent = `Press ▶ to play “${m.tracks[track].title}”`;
    shareTrack(track);
  }

  audio.onplaying = () => {
    rows[current]?.classList.add("playing");
    bigPlay.classList.add("playing");
  };
  audio.onpause = () => {
    rows[current]?.classList.remove("playing");
    bigPlay.classList.remove("playing");
  };
  audio.onended = () => {
    if (current + 1 < m.tracks.length) start(current + 1);
    else bigPlay.classList.remove("playing");
  };

  // ---- comments ----
  const owner = params.slice(0, 64);
  let cs: CommentsState = { items: {}, removed: {} };
  let me: Identity | null = null, myName = "";
  const opened = new Set<number>();
  const panels = rows.map((li) => $<HTMLElement>(".cpanel", li));
  const meReady = peekIdentity().then((i) => (me = i), () => null);
  void Promise.all([storeGet("commentname"), storeGet("artist")]).then(([a, b]) => (myName = a ?? b ?? ""));

  const visible = (t: number) =>
    Object.entries(cs.items).filter(([id, c]) => c.track === t && !isRemoved(params, cs, id)).sort(([, a], [, b]) => a.ts - b.ts);
  const drawCounts = () => rows.forEach((li, t) => { $(".cn", li).textContent = String(visible(t).length || ""); });
  const reloadComments = async () => { cs = await loadComments(m.comments!); drawCounts(); opened.forEach(drawList); };

  function drawList(t: number) {
    const box = $(".clist", panels[t]), items = visible(t);
    box.innerHTML = items.length ? items.map(([id, c]) => `
      <div class="comment"><div class="chead"><b>${esc(c.name || "anonymous")}</b>${c.a === owner ? ` <span class="chip hot">artist</span>` : ""}
        <small class="muted">${esc(c.a.slice(0, 8))}\u2026 \u00b7 ${new Date(c.ts).toLocaleString()}</small></div>
        <p>${esc(c.text)}</p>${me && (me.pk === c.a || me.pk === owner) ? `<button type="button" class="link" data-rm="${id}">Remove</button>` : ""}</div>`).join("")
      : `<p class="muted">No comments on this track yet.</p>`;
    box.querySelectorAll<HTMLButtonElement>("[data-rm]").forEach((b) => (b.onclick = async () => {
      if (b.dataset.sure !== "1") {
        b.dataset.sure = "1"; b.textContent = "Click again to remove";
        setTimeout(() => { b.dataset.sure = ""; b.textContent = "Remove"; }, 4000);
        return;
      }
      b.disabled = true; b.textContent = "Removing...";
      try { await removeComment(m.comments!, params, b.dataset.rm!); await reloadComments(); }
      catch (e) { b.textContent = `Error: ${(e as Error).message ?? e}`; }
    }));
  }

  function buildPanel(t: number) {
    const p = panels[t];
    const body = !m.comments
      ? `<p class="muted"><small>Comments are not available on this release${me?.pk === owner && !rel.legacy ? ": edit it to turn them on." : ", which was published before comments existed."}</small></p>`
      : me
        ? `<label class="field"><span>Your name</span><input class="cname" maxlength="40" value="${esc(myName)}" /></label>
           <textarea class="ctext" rows="3" maxlength="500" placeholder="Write a comment"></textarea>
           <div class="actions"><button type="button" class="primary cpost">Post comment</button><span class="cmsg muted"></span></div>`
        : `<div class="notice"><b>Only people with an identity can comment.</b> Everyone can read. <a href="#/identity">Create or import an identity</a> to join in.</div>`;
    p.innerHTML = `<div class="clist"></div>${body}`;
    drawList(t);
    const btn = p.querySelector<HTMLButtonElement>(".cpost");
    if (btn) btn.onclick = async () => {
      const name = $<HTMLInputElement>(".cname", p).value.trim(), text = $<HTMLTextAreaElement>(".ctext", p).value.trim(), msg = $(".cmsg", p);
      if (!text) return void (msg.textContent = "Write something first.");
      btn.disabled = true; msg.textContent = "Posting (a second of proof-of-work)...";
      try {
        await postComment(m.comments!, params, t, name, text);
        myName = name; void storePut("commentname", name);
        $<HTMLTextAreaElement>(".ctext", p).value = ""; msg.textContent = "";
        await reloadComments();
      } catch (e) { msg.textContent = `Error: ${(e as Error).message ?? e}`; }
      btn.disabled = false;
    };
  }

  rows.forEach((li, t) => ($<HTMLButtonElement>(".cbtn", li).onclick = (e) => {
    const open = panels[t].hidden;
    panels[t].hidden = !open;
    (e.currentTarget as HTMLElement).setAttribute("aria-expanded", String(open));
    if (open) { opened.add(t); buildPanel(t); } else opened.delete(t);
  }));
  void meReady.then(() => opened.forEach(buildPanel));
  if (m.comments) {
    void loadComments(m.comments).then((st) => { cs = st; drawCounts(); opened.forEach(drawList); }).catch(() => {});
    void watchRelease(m.comments).catch(() => {});
  }

  // ---- reports ----
  let rs: ReportsState = { reports: {} };
  const drawReports = () => {
    const all = reportsFor(rs, instance), box = $("#reports");
    rows.forEach((li, t) => { const n = all.filter((r) => r.track === t).length; $(".rn", li).textContent = String(n || ""); });
    const copyright = all.filter((r) => r.kind === "copyright").length;
    box.hidden = !all.length;
    box.innerHTML = all.length
      ? `<b>${all.length} report${all.length === 1 ? "" : "s"}</b> about this release${copyright ? ` (${copyright} about copyright)` : ""}. Reports are claims, not verdicts: nothing is hidden automatically.`
      : "";
  };
  const reloadReports = async () => { rs = await loadReports(); drawReports(); };
  const reportPanels = rows.map((li) => $<HTMLElement>(".rpanel", li));
  function buildReport(panel: HTMLElement, track: number, what: string) {
    panel.innerHTML = `
      <p><b>Report ${esc(what)}</b></p>
      <div class="radios">
        <label><input type="radio" name="k${track}" value="copyright" checked /> It may infringe copyright</label>
        <label><input type="radio" name="k${track}" value="illegal" /> It is illegal content</label>
        <label><input type="radio" name="k${track}" value="other" /> Something else</label>
      </div>
      <textarea class="rnote" rows="3" maxlength="300" placeholder="What is wrong? For copyright: who owns the rights, where to check."></textarea>
      <label class="field"><span>Contact (optional, public)</span><input class="rcontact" maxlength="100" /></label>
      <p class="muted"><small>To keep spam out, your Freenet node asks you to allow a few seconds of proof of work (<a href="https://github.com/soudasuwa/ante" target="_blank" rel="noopener noreferrer">ante</a>). The report is public and permanent.</small></p>
      <div class="actions"><button type="button" class="primary rsend">Send report</button><span class="rmsg muted"></span></div>`;
    const btn = $<HTMLButtonElement>(".rsend", panel), msg = $(".rmsg", panel);
    btn.onclick = async () => {
      const kind = (panel.querySelector<HTMLInputElement>("input[type=radio]:checked")?.value ?? "copyright") as Kind;
      const note = $<HTMLTextAreaElement>(".rnote", panel).value, contact = $<HTMLInputElement>(".rcontact", panel).value;
      if (kind === "other" && !note.trim()) return void (msg.textContent = "Say what is wrong.");
      btn.disabled = true;
      try {
        await sendReport({ target: instance, track, kind, note, contact }, (t) => (msg.textContent = t));
        panel.innerHTML = `<p class="ok">Thank you. Your report was sent.</p>`;
        await reloadReports();
      } catch (e) {
        msg.textContent = e instanceof ReportDeclined ? "Cancelled: nothing was sent." : `Error: ${(e as Error).message ?? e}`;
        btn.disabled = false;
      }
    };
  }
  rows.forEach((li, t) => ($<HTMLButtonElement>(".rbtn", li).onclick = (e) => {
    const open = reportPanels[t].hidden;
    reportPanels[t].hidden = !open;
    (e.currentTarget as HTMLElement).setAttribute("aria-expanded", String(open));
    if (open) buildReport(reportPanels[t], t, `“${m.tracks[t].title}”`);
  }));
  $("#report-release").onclick = (e) => {
    e.preventDefault();
    const panel = $("#rel-rpanel");
    panel.hidden = !panel.hidden;
    if (!panel.hidden) buildReport(panel, WHOLE_RELEASE, `the release “${m.title}”`);
  };
  void reloadReports().catch(() => {});

  const off = onRemoteChange(async () => {
    if (!location.hash.startsWith(hash)) return;
    try { if ((await loadRelease(instance, params)).meta.ts !== m.ts) $("#changed").hidden = false; } catch {}
    if (m.comments) { try { await reloadComments(); } catch {} }
  });
  window.addEventListener("hashchange", off, { once: true });
  $("#refresh").onclick = (e) => { e.preventDefault(); void releasePage(instance, params); };

  void meReady.then((id) => {
    if (id?.pk !== params.slice(0, 64)) return;
    if (rel.legacy) {
      $("#owner").innerHTML = `<p class="muted"><small>Published with an older version of FreeTunes: cannot be edited.</small></p>`;
      return;
    }
    $("#owner").innerHTML = `<a class="btn small" href="#/edit/${esc(instance)}.${esc(params)}">Edit release</a><button id="del" class="danger small" type="button">Remove</button>`;
    $("#del").onclick = () => confirmRemoval(rel);
  });
}

function confirmRemoval(rel: Release) {
  const box = $("#confirm");
  box.innerHTML = `<div class="confirm">
    <h3>Remove this release?</h3>
    <p>It disappears from FreeTunes and from the public directory, and the release is replaced by a notice that you removed it.</p>
    <p><b>Freenet cannot erase data.</b> The audio files stay on the network while nodes host them, and anyone who already has their addresses can still fetch them.</p>
    <label class="check"><input id="understand" type="checkbox" />I understand that this does not erase the audio from Freenet.</label>
    <div class="actions"><button id="yes" class="danger" type="button" disabled>Remove release</button><button id="no" type="button">Cancel</button><span id="rmsg" class="muted"></span></div></div>`;
  box.scrollIntoView({ behavior: "smooth", block: "center" });
  $<HTMLInputElement>("#understand").onchange = (e) => ($<HTMLButtonElement>("#yes").disabled = !(e.target as HTMLInputElement).checked);
  $("#no").onclick = () => (box.innerHTML = "");
  $("#yes").onclick = async () => {
    const msg = $("#rmsg"), yes = $<HTMLButtonElement>("#yes");
    yes.disabled = true;
    try {
      msg.textContent = "Removing...";
      await deleteRelease(rel.instance, rel.params, rel.meta.ts);
      const entry = (await loadDirectory()).entries[rel.instance];
      if (entry && !entry.removed) {
        msg.textContent = "Removing it from the public directory (a few seconds of proof-of-work)...";
        await listRelease(rel.instance, rel.params, entry.title, entry.artist, entry.cover ?? "", true);
      }
      await forgetRelease(`#/r/${rel.instance}.${rel.params}`);
      location.hash = "#/";
    } catch (e) { msg.textContent = `Error: ${e}`; yes.disabled = false; }
  };
}

// ---------------- identity ----------------
// ---------------- create: a track from the person's own LLM, through Walzer ----------------
const draft = { wish: "", answer: "", song: "" }; // survives leaving the page, not a reload
/** The track made on the create page, on its way to the publish form. */
let createdTrack: File | undefined;

/** Copy text. Not navigator.clipboard: Freenet's sandboxed iframe is not allowed to use it. */
function copyText(text: string, btn: HTMLButtonElement) {
  const t = document.createElement("textarea"), label = btn.textContent;
  t.value = text;
  document.body.append(t);
  t.select();
  btn.textContent = document.execCommand("copy") ? "Copied!" : "Could not copy";
  t.remove();
  btn.focus();
  btn.disabled = true; // so a second click cannot store "Copied!" as the label
  setTimeout(() => { btn.textContent = label; btn.disabled = false; }, 2000);
}

function createPage() {
  app.innerHTML = `
    <h1>Create a track</h1>
    <p class="muted">Make original music without playing an instrument: your own AI assistant (ChatGPT, Claude, Gemini or any other) writes the song as code, and FreeTunes plays it.</p>
    <div class="card">
      <h2>1. Ask your AI</h2>
      <label class="field"><span>What should it sound like? (optional)</span>
        <textarea id="wish" rows="3" maxlength="1000" placeholder="A calm lo-fi beat for a rainy evening, soft piano, about 80 bpm">${esc(draft.wish)}</textarea></label>
      <div class="actions"><button id="copy" type="button" class="primary">Copy the prompt</button><span class="muted">then paste it into your AI</span></div>
      <details><summary>See the prompt</summary><pre id="prompt" class="codebox" tabindex="0"></pre></details>
    </div>
    <div class="card">
      <h2>2. Paste its answer</h2>
      <label class="field"><span>The AI's answer</span>
        <textarea id="code" rows="6" spellcheck="false" placeholder="Paste the whole answer or only the code">${esc(draft.answer)}</textarea></label>
      <div class="actions"><button id="open" type="button" class="primary">Open in the studio</button><span id="omsg" class="muted" role="status"></span></div>
    </div>
    <div id="studio" hidden>
      <h2>3. Listen and edit</h2>
      <p class="muted">Press Play. Drag clips, move the gain sliders or change the code while it plays: every edit takes over at the next bar. Mute and solo are only for listening.</p>
      <div id="deck"></div>
      <div class="actions"><button id="render" type="button" class="primary">Make the track</button><span id="cmsg" class="muted" role="status"></span></div>
      <div id="problem" class="notice" hidden><p id="ptext" class="pre"></p><button id="fix" type="button">Copy the problem for your AI</button></div>
    </div>
    <div class="card" id="result" hidden>
      <h2 id="rtitle"></h2>
      <audio id="listen" controls></audio>
      <div class="actions"><button id="use" type="button" class="primary">Publish this track</button><a id="save" class="btn">Download MP3</a></div>
      <p class="muted"><small>Only the audio is published, not the code. Not happy with it? Edit it in the studio, or tell your AI what to change and paste the new answer.</small></p>
    </div>
    <p class="muted"><small>Music engine: <a href="https://github.com/DominikScholz/walzer" target="_blank" rel="noopener noreferrer">Walzer</a> (MIT), with CC0, Unlicense and MIT sounds.</small></p>`;

  const wish = $<HTMLTextAreaElement>("#wish"), code = $<HTMLTextAreaElement>("#code"), go = $<HTMLButtonElement>("#render");
  const showPrompt = () => ($("#prompt").textContent = buildPrompt(wish.value));
  showPrompt();
  wish.oninput = () => { draft.wish = wish.value; showPrompt(); };
  code.oninput = () => (draft.answer = code.value);
  $("#copy").onclick = (e) => copyText(buildPrompt(wish.value), e.currentTarget as HTMLButtonElement);

  const problem = (text: string) => {
    $("#problem").hidden = !text;
    $("#ptext").textContent = text;
    $("#fix").onclick = (e) => copyText(buildFix(text), e.currentTarget as HTMLButtonElement);
  };

  // Walzer's own editor (see scripts/walzer-editor.sh) in a frame that cannot reach this page: only messages cross.
  let studio: HTMLIFrameElement | undefined, broken = "", missing = "";
  const openStudio = () => {
    $("#studio").hidden = false;
    if (studio) return studio.contentWindow!.postMessage({ song: draft.song }, "*");
    studio = document.createElement("iframe");
    studio.sandbox.add("allow-scripts");
    studio.allow = "autoplay";
    studio.title = "Walzer studio";
    studio.src = "walzer/editor/index.html?__sandbox=1"; // the query makes a Freenet node serve it as a frame
    $("#deck").append(studio);
  };
  const fromStudio = (e: MessageEvent) => {
    if (!$("#deck")?.isConnected) return removeEventListener("message", fromStudio); // the person left the page
    const m = e.data?.walzer;
    if (!studio || e.source !== studio.contentWindow || !m) return;
    if (m.ready) studio.contentWindow!.postMessage({ song: draft.song }, "*");
    if (typeof m.code === "string") draft.song = m.code;
    if (m.state) broken = m.state === "error" ? String(m.error).slice(0, 500) : "";
    if (Array.isArray(m.missing)) missing = m.missing.length ? `These sounds are not available in FreeTunes: ${[...new Set(m.missing.map(String))].join(", ").slice(0, 300)}.` : "";
    if (m.state || m.missing) problem(broken || missing);
  };
  addEventListener("message", fromStudio);
  $("#open").onclick = () => {
    const song = extractCode(code.value);
    $("#omsg").textContent = song ? "" : "Paste your AI's answer first.";
    if (!song) return;
    draft.song = song;
    problem("");
    $("#result").hidden = true;
    openStudio();
    $("#studio").scrollIntoView({ behavior: "smooth" });
  };
  if (draft.song) openStudio();

  go.onclick = async () => {
    const msg = $("#cmsg"), result = $("#result"), source = draft.song;
    const step = (t: string) => (msg.textContent = t);
    problem("");
    $<HTMLAudioElement>("#listen").pause();
    result.hidden = true;
    go.disabled = true;
    try {
      const song = await (await import("./walzer")).renderSong(source, step);
      step("Converting to MP3...");
      const file = await toMp3(song.audio, `${song.title}.wav`);
      if (!result.isConnected) return; // the person left the page
      const url = URL.createObjectURL(file);
      $("#rtitle").textContent = song.title;
      $<HTMLAudioElement>("#listen").src = url;
      Object.assign($<HTMLAnchorElement>("#save"), { href: url, download: file.name });
      $("#use").onclick = async () => {
        if (!(await peekIdentity())) return void step("You are not signed in, and signing in reloads this page. Download the MP3, sign in on the Identity page, then add the file on the Publish page.");
        createdTrack = file;
        location.hash = "#/publish";
      };
      result.hidden = false;
      problem(song.warnings.join("\n"));
      step("Ready.");
    } catch (e) {
      if (!result.isConnected) return;
      step("");
      problem((e as Error).message);
    } finally {
      go.disabled = false;
    }
  };
}

async function publishPage() {
  if (await peekIdentity()) return releaseForm();
  app.innerHTML = `
    <h1>Publish a release</h1>
    <div class="card">
      <h2>First, sign in</h2>
      <p class="muted">Your releases belong to your <b>Viso</b> persona, which proves they are yours and lets you edit or remove them from any node.</p>
      <div class="actions"><a class="btn primary" href="#/identity">Sign in with Viso</a></div>
    </div>`;
}

async function identityPage() {
  app.innerHTML = `<h1>Identity</h1><div id="idbox"><p class="muted">Loading...</p></div>`;
  const box = $("#idbox");
  let me: Identity | null;
  try { me = await peekIdentity(); } catch (e) { box.innerHTML = `<p class="err">Could not read the identity: ${esc(String(e))}</p>`; return; }

  if (!me) {
    const kept = await localIdentityKey();
    if (kept) { try { await createLocalIdentity(kept); return void (await identityPage()); } catch {} }
    const saved = (await storeGet("viso-url")) || officialViso();
    box.innerHTML = `
      <p class="muted">Your identity is your <b>Viso</b> persona: the same one you use in other Freenet apps. Sign in once on this node: Viso opens, you pick a persona, and it lets FreeTunes publish and comment on its behalf. No key or seed is shared, and there is nothing to back up here.</p>
      <div class="card">
        <h2>Sign in with Viso</h2>
        <label class="field"><span>Address of your Viso site <small class="muted">(official by default, or paste your own)</small></span><input id="wurl" value="${esc(saved)}" placeholder="${esc(officialViso())}" spellcheck="false" /></label>
        <div class="actions"><button id="wgo" class="primary" type="button">Sign in with Viso</button><button id="wofficial" type="button">Use official</button><span id="wmsg" class="muted"></span></div>
      </div>
      <div class="card">
        <h2>Or create an identity here</h2>
        <p class="muted">No Viso needed: FreeTunes makes a new key on this node. You get a key to back up, and pasting it here (in this or another Freenet app, on any node) brings the same identity back.</p>
        <div class="actions"><button id="lnew" type="button">Create identity</button><span id="lmsg" class="muted"></span></div>
        <label class="field"><span>Already have a key? Paste it</span><input id="lkey" type="password" spellcheck="false" autocomplete="off" placeholder="64 hexadecimal characters" /></label>
        <div class="actions"><button id="limport" type="button">Use this key</button></div>
      </div>`;
    const local = async (key?: string) => {
      try { await createLocalIdentity(key); await identityPage(); } catch (e) { $("#lmsg").textContent = String((e as Error).message ?? e); }
    };
    $("#lnew").onclick = () => local();
    $("#limport").onclick = () => local($<HTMLInputElement>("#lkey").value);
    $("#wofficial").onclick = () => { $<HTMLInputElement>("#wurl").value = officialViso(); };
    $("#wgo").onclick = async () => {
      try {
        $("#wmsg").textContent = "Opening Viso...";
        goTo(await startSignIn($<HTMLInputElement>("#wurl").value.trim()));
      } catch (e) { $("#wmsg").textContent = String((e as Error).message ?? e); }
    };
    return;
  }

  const myArtists = await getMyArtists();
  const defaultArtist = (await storeGet("artist")) ?? (myArtists[0] || "");
  const currentCreatorName = (await getCreatorName(me.pk)) || "";
  const key = await localIdentityKey();
  box.innerHTML = `
    <div class="card">
      <h2>Signed in</h2>
      <p>${key ? "Identity" : "Viso persona"} <code title="${esc(me.pk)}">${esc(personaName(me.pk))}</code></p>
      <div class="actions">
        <a class="btn primary" href="#/a/${esc(me.pk)}">Your Creator Hub</a>
        <a class="btn" href="#/publish">Publish a release</a>
      </div>
    </div>

    <div class="card">
      <h2>Creator & Publisher Profile</h2>
      <p class="muted"><small>Set your public creator name for this persona (shown on your Creator Hub, discography, and in Radica).</small></p>
      <label class="field" style="margin-top:14px;">
        <span>Creator name</span>
        <input id="creator-name-field" maxlength="80" value="${esc(currentCreatorName)}" placeholder="e.g. Scobru, Blue Records, etc." />
      </label>
      <div class="actions">
        <button id="save-creator-name" type="button">Save creator name</button>
        <span id="creator-save-msg" class="muted"></span>
      </div>
    </div>

    <div class="card">
      <h2>Your Artists & Aliases</h2>
      <p class="muted"><small>You can publish music under multiple artist projects (bands, aliases, collaborations) with this account.</small></p>
      ${myArtists.length ? `
        <div style="display:flex; flex-direction:column; gap:10px; margin:14px 0;">
          ${myArtists.map((a) => `
            <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 14px; background:var(--surface-2); border-radius:8px; border:1px solid var(--line);">
              <div>
                <b style="font-size:1.05rem;">${esc(a)}</b>
              </div>
              <div style="display:flex; gap:8px;">
                <a class="btn small" href="#/a/${esc(me!.pk)}/${encodeURIComponent(a)}">View artist page</a>
              </div>
            </div>
          `).join("")}
        </div>
      ` : `<p class="muted">No artists created yet. When you publish a release, the artist name will appear here.</p>`}

      <label class="field" style="margin-top:14px;">
        <span>Default artist name</span>
        <input id="name" maxlength="80" value="${esc(defaultArtist)}" placeholder="Used as the default artist when you publish" />
      </label>
      <div class="actions">
        <button id="savename" type="button">Save default artist</button>
        <span id="nmsg" class="muted"></span>
      </div>
    </div>
    ${key ? `<div class="card">
      <h2>Back up your key</h2>
      <p class="muted">This identity was made here, so this key is the only way to get it back. Keep it secret: whoever has it can publish as you.</p>
      <div class="actions"><button id="kshow" type="button">Show key</button><button id="kdl" type="button">Download key</button></div>
      <p><code id="kval" hidden>${esc(key)}</code></p>
    </div>` : ""}
    <div class="card">
      <h2>Sign out</h2>
      <p class="muted">This node forgets the sign-in. Your releases stay yours: sign in again, here or on another node, to edit them.</p>
      <div class="actions"><button id="out" type="button">Sign out</button></div>
    </div>`;

  $("#save-creator-name").onclick = async () => {
    const val = $<HTMLInputElement>("#creator-name-field").value.trim();
    const btn = $<HTMLButtonElement>("#save-creator-name");
    const msg = $<HTMLElement>("#creator-save-msg");
    btn.disabled = true;
    try {
      await setCreatorName(val, me!.pk);
      msg.textContent = "Saved.";
      setTimeout(() => { msg.textContent = ""; }, 2000);
    } catch (e) {
      msg.textContent = `Could not save: ${esc(String(e))}`;
    } finally {
      btn.disabled = false;
    }
  };
  $("#savename").onclick = async () => {
    const val = $<HTMLInputElement>("#name").value.trim();
    if (val) {
      await storePut("artist", val);
      await addMyArtist(val);
    }
    $("#nmsg").textContent = "Saved.";
  };
  if (key) {
    $("#kshow").onclick = () => { $("#kval").hidden = !$("#kval").hidden; };
    $("#kdl").onclick = () => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([`FreeTunes identity key: keep it secret.\n${key}\n`], { type: "text/plain" }));
      a.download = `identity-${personaName(me!.pk).slice(0, 8)}.txt`;
      a.click();
    };
  }
  $("#out").onclick = async () => {
    if (key && !confirm("Signing out deletes the key from this node. Without your backup this identity is lost. Sign out?")) return;
    await signOut(); await identityPage();
  };
}

const goTo = (href: string) => (window.parent !== window ? parent.postMessage({ __freenet_shell__: true, type: "navigate", href }, "*") : void (location.href = href));

async function signInCallback(q: URLSearchParams) {
  app.innerHTML = `<h1>Viso</h1><p class="muted">Checking the proof...</p>`;
  let html: string;
  try {
    html = `<div class="notice"><b>Signed in</b> as the Viso persona <code>${esc(personaName(await finishSignIn(q)))}</code>.</div>`;
  } catch (e) {
    html = `<div class="notice"><b>Not signed in.</b> ${esc(String((e as Error).message ?? e))}</div>`;
  }
  history.replaceState(null, "", location.pathname + "#/identity");
  app.innerHTML = `<h1>Viso</h1>${html}<div class="actions"><a class="btn primary" href="#/identity">Continue</a></div>`;
}

// ---------------- admin ----------------
async function admin() {
  const me = await peekIdentity();
  const userIsMaintainer = isMaintainer(me?.pk);
  const userIsMod = isModerator(me?.pk);

  app.innerHTML = `
    <p><a href="#/">← Back to Explore</a></p>
    <div style="display:flex; justify-content:space-between; align-items:baseline; margin-bottom:1rem; flex-wrap:wrap; gap:10px;">
      <h1 style="margin:0;">Directory Moderation</h1>
      <span class="muted" style="font-size:0.85rem;">FreeTunes Public Governance</span>
    </div>

    ${userIsMod ? `
      <div class="banner ok" style="margin-bottom:1.5rem; display:flex; align-items:center; gap:12px; padding:14px 18px; background:rgba(0,168,255,0.08); border:1px solid rgba(0,168,255,0.3); border-radius:8px;">
        <span class="chip" style="background:#00a8ff; color:#fff; font-weight:700; margin:0;">${userIsMaintainer ? "Maintainer" : "Moderator"}</span>
        <div style="font-size:0.9rem;">
          Signed in with Viso as <b>${esc(me!.pk.slice(0, 8))}…${esc(me!.pk.slice(-6))}</b>.
          <span class="muted">You are authorized to publish signed blocklists directly using your delegated session key (no raw secret key needed).</span>
        </div>
      </div>
    ` : `
      <div class="banner warn" style="margin-bottom:1.5rem; padding:14px 18px; background:rgba(255,165,0,0.08); border:1px solid rgba(255,165,0,0.3); border-radius:8px;">
        <div style="font-weight:700; color:#ffb020; margin-bottom:4px;">Not signed in as Maintainer or Moderator</div>
        <p class="muted" style="margin:0; font-size:0.9rem;">
          To moderate using your Viso persona, <a href="#/identity">sign in with Viso</a> using the maintainer persona (<code>${esc(FREETUNES_MAINTAINER.slice(0, 8))}…</code>) or an authorized moderator key.
          Alternatively, you can provide an admin secret key below.
        </p>
      </div>
    `}

    <div class="card" style="margin-bottom:1.5rem;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
        <h3 style="margin:0;">Legacy Data Migration</h3>
        <span class="muted" style="font-size:0.8rem;">
          <code>${esc(LEGACY_DIRECTORY_ID.slice(0, 8))}…</code> ·
          <code>${esc(LEGACY_LABELS_ID.slice(0, 8))}…</code> ·
          <code>${esc(LEGACY_REPORTS_ID.slice(0, 8))}…</code>
        </span>
      </div>
      <p class="muted" style="font-size:0.85rem; margin-top:0;">
        Copy existing releases, label claims, blocklist IDs, and reports from the previous global contracts into the new hardened contracts without re-uploading audio.
        (Migrating legacy blocklist IDs requires signing in as Maintainer/Moderator or entering the admin secret below.)
      </p>
      <div class="actions" style="display:flex; align-items:center; flex-wrap:wrap; gap:10px;">
        <button id="scan-legacy" class="btn" type="button">Scan legacy contracts</button>
        <button id="run-legacy" class="primary" type="button" disabled hidden>Migrate to new contracts</button>
        <span id="legacy-msg" class="muted" style="font-size:0.9rem;"></span>
      </div>
      <div id="legacy-preview" style="margin-top:12px;"></div>
    </div>

    <div class="card" style="margin-bottom:1.5rem;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
        <h3 style="margin:0;">Active Blocklist</h3>
        <span id="bl-count" class="muted" style="font-size:0.85rem;">Loading...</span>
      </div>
      <p class="muted" style="font-size:0.85rem; margin-top:0;">Release IDs hidden from the public directory (Explore, Artists, and Search), one ID per line.</p>

      ${userIsMod ? `
        <details style="margin-bottom:10px;">
          <summary class="muted" style="cursor:pointer; font-size:0.8rem;">Manual secret key fallback (optional)</summary>
          <input id="sk" type="password" autocomplete="off" placeholder="Optional raw admin secret (hex)" style="margin-top:6px;" />
        </details>
      ` : `
        <input id="sk" type="password" autocomplete="off" placeholder="Admin secret (hex)" style="margin-bottom:10px;" />
      `}

      <textarea id="bl" rows="6" placeholder="Release IDs, one per line (e.g. 5x...)" style="font-family:monospace; font-size:0.85rem;"></textarea>
      <label class="field" style="margin-top:10px;">
        <span>Blocked Owner Personas (optional, 64-char hex pubkeys, one per line)</span>
        <textarea id="bl-owners" rows="3" placeholder="Owner persona hex keys, one per line" style="font-family:monospace; font-size:0.85rem;"></textarea>
      </label>
      <div class="actions" style="margin-top:10px; display:flex; align-items:center; gap:12px;">
        <button id="go" class="primary" type="button">${userIsMod ? "Sign & Publish Blocklist" : "Publish Blocklist"}</button>
        <span id="msg" class="muted" style="font-size:0.9rem;"></span>
      </div>
    </div>

    <div class="card" style="margin-bottom:1.5rem;">
      <h3 style="margin:0 0 8px;">Label Name Pins &amp; Squatter Bans</h3>
      <p class="muted" style="font-size:0.85rem; margin-top:0;">Pin a label name to an owner persona (<code>name = owner_pk_hex</code>) or reserve/block it (<code>name =</code>). Banned persona keys cannot hold or claim label names.</p>
      <label class="field">
        <span>Pinned / Reserved Label Names (one <code>name = owner_hex</code> per line)</span>
        <textarea id="label-pins" rows="4" placeholder="blue records = 464b57...&#10;official =" style="font-family:monospace; font-size:0.85rem;"></textarea>
      </label>
      <label class="field" style="margin-top:8px;">
        <span>Banned Label Personas (64-char hex pubkeys, one per line)</span>
        <textarea id="label-banned" rows="2" placeholder="Squatter persona hex keys, one per line" style="font-family:monospace; font-size:0.85rem;"></textarea>
      </label>
      <div class="actions" style="margin-top:10px; display:flex; align-items:center; gap:12px;">
        <button id="save-labels" class="primary" type="button">${userIsMod ? "Sign & Publish Label Pins" : "Publish Label Pins"}</button>
        <span id="label-msg" class="muted" style="font-size:0.9rem;"></span>
      </div>
    </div>

    <div class="card" style="margin-bottom:1.5rem; background:rgba(255,255,255,0.02); font-size:0.85rem;">
      <h4 style="margin:0 0 8px;">Federated Governance & Roles</h4>
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap:12px;">
        <div>
          <b>Maintainer:</b> <span class="chip" style="background:#00a8ff; color:#fff; font-size:0.75rem;">Root Admin</span><br/>
          <code style="word-break:break-all;">${FREETUNES_MAINTAINER}</code>
        </div>
        <div>
          <b>Default Moderators:</b> <span class="chip" style="background:#00a878; color:#fff; font-size:0.75rem;">Mod</span><br/>
          ${FREETUNES_DEFAULT_MODS.map((m) => `<code style="word-break:break-all;">${m}</code>`).join("<br/>")}
        </div>
      </div>
      <p class="muted" style="margin:8px 0 0; font-size:0.8rem;">
        Blocklists, label pins, and report moderation updates are verified by their smart contracts in Freenet. Signed updates from the Maintainer or authorized Moderators take effect immediately on-chain.
      </p>
    </div>

    <h2>Community Reports Queue</h2>
    <div id="reps" class="card"><p class="muted">Loading reports...</p></div>
    <details class="card" style="margin-top:1rem;">
      <summary style="cursor:pointer; font-weight:600;">Report Moderation Lists (Dismissed &amp; Banned)</summary>
      <label class="field" style="margin-top:10px;">
        <span>Dismissed Targets (release IDs, one per line)</span>
        <textarea id="mod-targets" rows="3" style="font-family:monospace; font-size:0.85rem;"></textarea>
      </label>
      <label class="field" style="margin-top:8px;">
        <span>Dismissed Report Keys (<code>target:track:identity</code>, one per line)</span>
        <textarea id="mod-keys" rows="3" style="font-family:monospace; font-size:0.85rem;"></textarea>
      </label>
      <label class="field" style="margin-top:8px;">
        <span>Banned Ante Identities (64-char hex pubkeys, one per line)</span>
        <textarea id="mod-banned" rows="3" style="font-family:monospace; font-size:0.85rem;"></textarea>
      </label>
      <div class="actions" style="margin-top:10px; display:flex; align-items:center; gap:12px;">
        <button id="save-rep-mod" class="primary" type="button">Save Report Moderation</button>
        <span id="rep-mod-msg" class="muted" style="font-size:0.9rem;"></span>
      </div>
    </details>
  `;

  try {
    const dir = await loadDirectory();
    $<HTMLTextAreaElement>("#bl").value = dir.blocked.list.join("\n");
    $<HTMLTextAreaElement>("#bl-owners").value = (dir.blocked.owners ?? []).join("\n");
    const countEl = $("#bl-count");
    if (countEl) {
      const nOwners = (dir.blocked.owners ?? []).length;
      countEl.textContent = `${dir.blocked.list.length} release${dir.blocked.list.length === 1 ? "" : "s"}${nOwners ? `, ${nOwners} owner${nOwners === 1 ? "" : "s"}` : ""} currently blocked`;
    }
  } catch (e) {
    $("#msg").textContent = `Could not load the directory: ${e}`;
  }

  try {
    const ls = await loadLabelsState();
    $<HTMLTextAreaElement>("#label-pins").value = Object.entries(ls.pins.map).map(([k, v]) => `${k} = ${v}`).join("\n");
    $<HTMLTextAreaElement>("#label-banned").value = (ls.pins.banned ?? []).join("\n");
  } catch (e) {
    $("#label-msg").textContent = `Could not load labels state: ${e}`;
  }

  let modState: ReportsModerationState = { ts: 0, dismissed_keys: [], dismissed_targets: [], banned_identities: [], sig: "" };
  const linesOf = (sel: string) => $<HTMLTextAreaElement>(sel).value.split("\n").map((l) => l.trim()).filter(Boolean);
  const saveModeration = async (next: Pick<ReportsModerationState, "dismissed_keys" | "dismissed_targets" | "banned_identities">) => {
    const skVal = $<HTMLInputElement>("#sk")?.value?.trim() || "";
    const status = $("#rep-mod-msg");
    status.textContent = "Signing report moderation...";
    try {
      await moderateReports(skVal, next);
      modState = { ...modState, ...next };
      $<HTMLTextAreaElement>("#mod-targets").value = modState.dismissed_targets.join("\n");
      $<HTMLTextAreaElement>("#mod-keys").value = modState.dismissed_keys.join("\n");
      $<HTMLTextAreaElement>("#mod-banned").value = modState.banned_identities.join("\n");
      status.textContent = "✓ Report moderation published.";
      void admin();
    } catch (e) {
      status.textContent = `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  try {
    const repState = await loadReports();
    modState = { ...modState, ...(repState.moderation ?? {}) };
    $<HTMLTextAreaElement>("#mod-targets").value = (modState.dismissed_targets ?? []).join("\n");
    $<HTMLTextAreaElement>("#mod-keys").value = (modState.dismissed_keys ?? []).join("\n");
    $<HTMLTextAreaElement>("#mod-banned").value = (modState.banned_identities ?? []).join("\n");
    const all = Object.entries(repState.reports).sort(([, a], [, b]) => b.ts - a.ts);
    const box = $("#reps");
    const byRelease = new Map<string, typeof all>();
    for (const entry of all) byRelease.set(entry[1].target, [...(byRelease.get(entry[1].target) ?? []), entry]);

    box.innerHTML = all.length
      ? [...byRelease].sort(([, a], [, b]) => b.length - a.length).map(([target, rs]) => {
          const blText = $<HTMLTextAreaElement>("#bl")?.value ?? "";
          const isAlreadyBlocked = blText.split("\n").map((s) => s.trim()).includes(target);
          return `
            <div class="rep" style="padding:12px; margin-bottom:10px; border-bottom:1px solid rgba(255,255,255,0.06);">
              <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
                <div>
                  <b>${rs.length} report${rs.length === 1 ? "" : "s"}</b> · <code>${esc(target)}</code>
                  ${isAlreadyBlocked ? `<span class="chip" style="background:#e74c3c; color:#fff; margin-left:6px;">Blocked</span>` : ""}
                </div>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                  <button type="button" class="btn small ${isAlreadyBlocked ? "" : "primary"}" data-block="${esc(target)}">
                    ${isAlreadyBlocked ? "Already in blocklist" : "+ Add to blocklist"}
                  </button>
                  <button type="button" class="btn small" data-dismiss-target="${esc(target)}">Dismiss target</button>
                </div>
              </div>
              <div style="margin-top:8px;">
                ${rs.map(([rkey, r]) => `
                  <div style="margin:6px 0; display:flex; justify-content:space-between; gap:8px; align-items:flex-start; flex-wrap:wrap;">
                    <p style="margin:0;"><span class="chip">${esc(r.kind)}</span> ${r.track === WHOLE_RELEASE ? "release" : `track ${r.track + 1}`} · ${esc(r.note || "(no note)")}
                    <small class="muted" style="display:block; margin-top:2px;">${r.contact ? `contact: ${esc(r.contact)} · ` : ""}ante ${esc(r.a.slice(0, 8))}… · ${new Date(r.ts).toLocaleString()}</small></p>
                    <div style="display:flex; gap:6px;">
                      <button type="button" class="btn small" data-dismiss-key="${esc(rkey)}">Dismiss</button>
                      <button type="button" class="btn small danger" data-ban-id="${esc(r.a)}">Ban reporter</button>
                    </div>
                  </div>
                `).join("")}
              </div>
            </div>`;
        }).join("")
      : `<p class="muted">No community reports.</p>`;

    box.querySelectorAll<HTMLButtonElement>("[data-block]").forEach((b) => (b.onclick = () => {
      const t = $<HTMLTextAreaElement>("#bl");
      const id = b.dataset.block!;
      const current = t.value.split("\n").map((l) => l.trim()).filter(Boolean);
      if (!current.includes(id)) {
        current.push(id);
        t.value = current.join("\n");
      }
      b.textContent = "✓ Added to list";
      b.classList.remove("primary");
      const countEl = $("#bl-count");
      if (countEl) countEl.textContent = `${current.length} release${current.length === 1 ? "" : "s"} in blocklist`;
    }));
    box.querySelectorAll<HTMLButtonElement>("[data-dismiss-target]").forEach((b) => (b.onclick = () => {
      const targets = new Set([...linesOf("#mod-targets"), b.dataset.dismissTarget!]);
      void saveModeration({ dismissed_targets: [...targets], dismissed_keys: linesOf("#mod-keys"), banned_identities: linesOf("#mod-banned") });
    }));
    box.querySelectorAll<HTMLButtonElement>("[data-dismiss-key]").forEach((b) => (b.onclick = () => {
      const keys = new Set([...linesOf("#mod-keys"), b.dataset.dismissKey!]);
      void saveModeration({ dismissed_targets: linesOf("#mod-targets"), dismissed_keys: [...keys], banned_identities: linesOf("#mod-banned") });
    }));
    box.querySelectorAll<HTMLButtonElement>("[data-ban-id]").forEach((b) => (b.onclick = () => {
      const banned = new Set([...linesOf("#mod-banned"), b.dataset.banId!.toLowerCase()]);
      void saveModeration({ dismissed_targets: linesOf("#mod-targets"), dismissed_keys: linesOf("#mod-keys"), banned_identities: [...banned] });
    }));
  } catch (e) {
    $("#reps").innerHTML = `<p class="err">Could not load the reports: ${esc(String(e))}</p>`;
  }

  $("#save-rep-mod").onclick = () => void saveModeration({
    dismissed_targets: linesOf("#mod-targets"),
    dismissed_keys: linesOf("#mod-keys"),
    banned_identities: linesOf("#mod-banned"),
  });

  $("#save-labels").onclick = async () => {
    const skVal = $<HTMLInputElement>("#sk")?.value?.trim() || "";
    const msgEl = $("#label-msg");
    const map: Record<string, string> = {};
    for (const line of linesOf("#label-pins")) {
      const eq = line.indexOf("=");
      if (eq < 0) { msgEl.textContent = `Invalid pin line: ${line} (expected name = owner_hex)`; return; }
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      if (k) map[k] = v;
    }
    const banned = linesOf("#label-banned");
    msgEl.textContent = "Signing and publishing label pins...";
    try {
      await updateLabelPins(skVal, map, banned);
      msgEl.textContent = `✓ Saved ${Object.keys(map).length} pin(s) and ${banned.length} banned persona(s).`;
    } catch (e) {
      msgEl.textContent = `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  $("#go").onclick = async () => {
    const list = linesOf("#bl");
    const owners = linesOf("#bl-owners");
    const skVal = $<HTMLInputElement>("#sk")?.value?.trim() || "";
    $("#msg").textContent = "Signing and publishing blocklist...";
    try {
      await blockReleases(skVal, list, owners);
      $("#msg").textContent = `✓ Success: ${list.length} release${list.length === 1 ? "" : "s"} and ${owners.length} owner${owners.length === 1 ? "" : "s"} blocked in public directory.`;
      const countEl = $("#bl-count");
      if (countEl) countEl.textContent = `${list.length} release${list.length === 1 ? "" : "s"}${owners.length ? `, ${owners.length} owner${owners.length === 1 ? "" : "s"}` : ""} currently blocked`;
    } catch (e) {
      $("#msg").textContent = `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  let lastLegacyScan: LegacyMigrationScan | null = null;
  const scanBtn = $<HTMLButtonElement>("#scan-legacy");
  const runBtn = $<HTMLButtonElement>("#run-legacy");
  const legacyMsg = $("#legacy-msg");
  const legacyPreview = $("#legacy-preview");

  const renderMigrationPreview = (scan: LegacyMigrationScan) => {
    const dir = scan.directory;
    const lab = scan.labels;
    const rep = scan.reports;
    const totalPending = dir.eligible.length + dir.missingBlocked.length + lab.eligible.length + rep.eligible.length;
    const foundList = [
      `directory: ${scan.found.directory ? "found" : "not found"}`,
      `labels: ${scan.found.labels ? "found" : "not found"}`,
      `reports: ${scan.found.reports ? "found" : "not found"}`,
    ].join(" · ");

    const pendingItems: string[] = [];
    for (const id of dir.missingBlocked) {
      pendingItems.push(`<li><span class="chip">blocklist</span> <code>${esc(id)}</code></li>`);
    }
    for (const { id, entry } of dir.eligible) {
      pendingItems.push(
        `<li><span class="chip">release</span> <a href="#/r/${esc(id)}.${esc(entry.params)}">${esc(entry.title)}</a> — ${esc(entry.artist)} <code style="font-size:0.78rem;">${esc(id)}</code>${entry.removed ? ` <span class="muted">(tombstone)</span>` : ""}</li>`,
      );
    }
    for (const { key, claim } of lab.eligible) {
      pendingItems.push(
        `<li><span class="chip">label</span> <b>${esc(claim.name)}</b> <code style="font-size:0.78rem;">${esc(key)}</code>${claim.removed ? ` <span class="muted">(released)</span>` : ""}</li>`,
      );
    }
    for (const { key, report } of rep.eligible) {
      pendingItems.push(
        `<li><span class="chip">report</span> ${esc(report.kind)} on <code>${esc(report.target)}</code> <code style="font-size:0.78rem;">${esc(key.slice(0, 24))}…</code></li>`,
      );
    }

    const skippedAll = [
      ...dir.skipped.map((s) => ({ kind: "release", ...s })),
      ...lab.skipped.map((s) => ({ kind: "label", ...s })),
      ...rep.skipped.map((s) => ({ kind: "report", ...s })),
    ];

    legacyPreview.innerHTML = `
      <p class="muted" style="font-size:0.82rem; margin:0 0 8px;">Legacy contracts checked — ${esc(foundList)}</p>
      <p style="font-size:0.88rem; margin:0 0 8px;">
        Ready to migrate:
        <b>${dir.eligible.length}</b> release${dir.eligible.length === 1 ? "" : "s"},
        <b>${dir.missingBlocked.length}</b> blocklist ID${dir.missingBlocked.length === 1 ? "" : "s"},
        <b>${lab.eligible.length}</b> label${lab.eligible.length === 1 ? "" : "s"},
        <b>${rep.eligible.length}</b> report${rep.eligible.length === 1 ? "" : "s"}.
        <span class="muted">(Already present: ${dir.alreadyPresent} releases, ${lab.alreadyPresent} labels, ${rep.alreadyPresent} reports.)</span>
      </p>
      ${pendingItems.length ? `
        <ul style="max-height:220px; overflow:auto; margin:8px 0; padding:8px 8px 8px 24px; background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:6px; font-size:0.84rem; line-height:1.5;">
          ${pendingItems.join("")}
        </ul>
      ` : `<p class="muted" style="font-size:0.85rem; margin:6px 0;">Nothing new to migrate.</p>`}
      ${skippedAll.length ? `
        <details style="margin-top:8px; font-size:0.83rem;">
          <summary class="muted" style="cursor:pointer;">Skipped / incompatible items (${skippedAll.length})</summary>
          <ul style="max-height:180px; overflow:auto; margin:6px 0 0; padding:6px 6px 6px 22px; line-height:1.45;">
            ${skippedAll.map((s) => `
              <li>
                <span class="chip">${esc(s.kind)}</span>
                ${s.kind === "release" && s.params
                  ? `<a href="#/r/${esc(s.id)}.${esc(s.params)}">${esc(s.label)}</a>`
                  : `<span>${esc(s.label)}</span>`}
                <code style="font-size:0.76rem;">${esc(s.id)}</code> —
                <span class="muted">${esc(s.reason)}</span>
              </li>
            `).join("")}
          </ul>
        </details>
      ` : ""}
    `;

    runBtn.hidden = totalPending === 0;
    runBtn.disabled = totalPending === 0;
  };

  scanBtn.onclick = async () => {
    scanBtn.disabled = true;
    runBtn.disabled = true;
    legacyMsg.textContent = "Scanning legacy contracts…";
    try {
      lastLegacyScan = await scanLegacyMigration((m) => { legacyMsg.textContent = m; });
      renderMigrationPreview(lastLegacyScan);
      const totalPending =
        lastLegacyScan.directory.eligible.length +
        lastLegacyScan.directory.missingBlocked.length +
        lastLegacyScan.labels.eligible.length +
        lastLegacyScan.reports.eligible.length;
      legacyMsg.textContent = totalPending
        ? `Scan complete: ${totalPending} item${totalPending === 1 ? "" : "s"} ready to migrate.`
        : "Scan complete: nothing to migrate.";
    } catch (e) {
      legacyMsg.textContent = `Scan error: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      scanBtn.disabled = false;
    }
  };

  runBtn.onclick = async () => {
    if (!lastLegacyScan) return;
    scanBtn.disabled = true;
    runBtn.disabled = true;
    const skVal = $<HTMLInputElement>("#sk")?.value?.trim() || "";
    try {
      const res = await runLegacyMigration(lastLegacyScan, skVal, (m) => { legacyMsg.textContent = m; });
      const failures = [
        ...(res.blocklistError ? [{ kind: "blocklist", id: "blocklist", label: "Legacy blocklist IDs", error: res.blocklistError }] : []),
        ...res.dirFailed.map((f) => ({ kind: "release", ...f })),
        ...res.labelsFailed.map((f) => ({ kind: "label", ...f })),
        ...res.reportsFailed.map((f) => ({ kind: "report", ...f })),
      ];
      legacyMsg.textContent =
        `Done: ${res.dirOk} release${res.dirOk === 1 ? "" : "s"}, ${res.labelsOk} label${res.labelsOk === 1 ? "" : "s"}, ${res.reportsOk} report${res.reportsOk === 1 ? "" : "s"} migrated` +
        `${res.blocklistUpdated ? ", blocklist updated" : ""}` +
        `${failures.length ? ` (${failures.length} failed)` : ""}.`;
      legacyPreview.innerHTML = `
        <p style="font-size:0.88rem; margin:0 0 8px;">
          Migration finished. <a href="#/">Open Explore →</a>
        </p>
        ${failures.length ? `
          <details open style="font-size:0.83rem;">
            <summary style="cursor:pointer; color:#ffb020;">Failures (${failures.length})</summary>
            <ul style="max-height:180px; overflow:auto; margin:6px 0 0; padding:6px 6px 6px 22px; line-height:1.45;">
              ${failures.map((f) => `<li><span class="chip">${esc(f.kind)}</span> ${esc(f.label)} <code style="font-size:0.76rem;">${esc(f.id)}</code> — <span class="err">${esc(f.error)}</span></li>`).join("")}
            </ul>
          </details>
        ` : ""}
      `;
      if (res.blocklistUpdated) {
        try {
          const dir = await loadDirectory();
          $<HTMLTextAreaElement>("#bl").value = dir.blocked.list.join("\n");
          $<HTMLTextAreaElement>("#bl-owners").value = (dir.blocked.owners ?? []).join("\n");
          const countEl = $("#bl-count");
          if (countEl) {
            const nOwners = (dir.blocked.owners ?? []).length;
            countEl.textContent = `${dir.blocked.list.length} release${dir.blocked.list.length === 1 ? "" : "s"}${nOwners ? `, ${nOwners} owner${nOwners === 1 ? "" : "s"}` : ""} currently blocked`;
          }
        } catch {
          // ignore refresh error
        }
      }
      lastLegacyScan = null;
      runBtn.hidden = true;
    } catch (e) {
      legacyMsg.textContent = `Migration error: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      scanBtn.disabled = false;
    }
  };
}

// Initialize header search bar and start routing
initHeaderSearch();
// ---------------- library: saved releases, followed artists, your playlists and labels (private, on this node) ----------------
interface Lib {
  saved: string[]; // "<instance>.<params>"
  follows: string[]; // "<owner pk>/<artist name lowercased>"
  mine: { id: string; params: string; title: string; kind: CollectionMeta["kind"] }[];
}
let libP: Promise<Lib> | undefined;
const getLib = (): Promise<Lib> => (libP ??= storeGet("library").then((s): Lib => ({ saved: [], follows: [], mine: [], ...(s ? JSON.parse(s) : {}) })));
const saveLib = async (change: (l: Lib) => void) => { const l = await getLib(); change(l); await storePut("library", JSON.stringify(l)); };
/** Add `v` if missing, remove it if present; true when it is now in. */
const toggle = (list: string[], v: string) => { const i = list.indexOf(v); if (i >= 0) list.splice(i, 1); else list.push(v); return i < 0; };
const listed = async () => Object.entries((await loadDirectory()).entries).filter(([, e]) => !e.removed);
const followsEntry = (l: Lib, e: DirEntry) => l.follows.includes(`${e.params.slice(0, 64)}/${e.artist.trim().toLowerCase()}`);

/** Panel to put a track (playlist) or a whole release (label) into one of your collections, or a new one. */
async function openAddTo(panel: HTMLElement, kind: CollectionMeta["kind"], item: CollectionItem) {
  const mine = (await getLib()).mine.filter((c) => c.kind === kind);
  panel.hidden = false;
  panel.innerHTML = `
    <p style="margin-top:0;"><b>Add to a ${kind}</b></p>
    <div class="chips">${mine.map((c, i) => `<button type="button" class="chip" data-to="${i}">${esc(c.title)}</button>`).join("") || `<span class="muted">You have no ${kind}s yet.</span>`}</div>
    <div class="actions">
      <input id="new-col" maxlength="120" placeholder="New ${kind} name" />
      <button type="button" class="btn small primary" id="new-col-go">Create</button>
      <button type="button" class="btn small" id="addto-close" aria-label="Close">✕</button>
      <span class="muted" id="addto-msg"></span>
    </div>`;
  const msg = panel.querySelector<HTMLElement>("#addto-msg")!;
  const run = async (work: () => Promise<string>) => {
    const btns = panel.querySelectorAll<HTMLButtonElement>("button");
    btns.forEach((b) => (b.disabled = true));
    msg.textContent = "Saving...";
    try { msg.innerHTML = await work(); } catch (e) { msg.textContent = String((e as Error).message ?? e); }
    btns.forEach((b) => (b.disabled = false));
  };
  const link = (id: string, params: string, title: string) => `Added to <a href="#/c/${id}.${params}">${esc(title)}</a>.`;
  panel.querySelectorAll<HTMLButtonElement>("[data-to]").forEach((b) => (b.onclick = () => run(async () => {
    const c = mine[+b.dataset.to!], cur = await loadCollection(c.id);
    if (cur.items.some((x) => x.r === item.r && x.t === item.t)) return "Already there.";
    if (cur.items.length >= 500) return "This collection is full (500 items).";
    await updateCollection(c.id, c.params, { title: cur.title, kind: cur.kind, about: cur.about, items: [...cur.items, item] }, cur.ts);
    return link(c.id, c.params, c.title);
  })));
  panel.querySelector<HTMLButtonElement>("#new-col-go")!.onclick = () => run(async () => {
    const title = panel.querySelector<HTMLInputElement>("#new-col")!.value.trim();
    if (!title) return `Give the ${kind} a name.`;
    if (kind === "label") {
      const ls = await loadLabelsState(), k = labelKey(title), taken = ls.names[k], pinned = ls.pins.map[k], mePk = (await peekIdentity())?.pk;
      if (pinned !== undefined && pinned !== mePk) return pinned ? `The label name "${esc(title)}" is pinned to another curator.` : `The label name "${esc(title)}" is reserved.`;
      if (taken && !taken.removed && taken.params.slice(0, 64) !== mePk) return `The label name "${esc(taken.name)}" is already taken: pick another.`;
    }
    const { instance, params } = await publishCollection({ title, kind, items: [item] });
    await saveLib((l) => l.mine.push({ id: instance, params, title, kind }));
    if (kind === "label") await claimLabel(title, instance, params);
    return link(instance, params, title);
  });
  panel.querySelector<HTMLButtonElement>("#addto-close")!.onclick = () => (panel.hidden = true);
}

/** A track a queue player can play. */
interface QTrack { title: string; artist: string; href: string; cover?: string; chunks: ChunkRef[]; fec?: TrackMeta["fec"] }

/** A bare queue player for playlists and radio. `next()` gives the following track, or null at the end. */
function queuePlayer(box: HTMLElement, next: () => Promise<QTrack | null>) {
  box.innerHTML = `
    <div class="card qplayer">
      <div class="qart"></div>
      <div class="qinfo">
        <b class="qtitle">Press play</b><br /><small class="qby muted"></small>
        <div class="bc-status muted qstatus"></div>
        <div class="actions"><button type="button" class="btn small primary qplay">Play</button><button type="button" class="btn small qskip">Skip ⏭</button></div>
      </div>
      <audio preload="none"></audio>
    </div>`;
  const q = <T extends Element>(s: string) => box.querySelector<T>(s)!;
  const audio = q<HTMLAudioElement>("audio"), streamer = new Streamer(audio), st = q<HTMLElement>(".qstatus");
  let started = false, gen = 0;
  const go = async (): Promise<void> => {
    started = true;
    const me = ++gen;
    st.textContent = "Loading...";
    const t = await next().catch(() => null);
    if (me !== gen) return;
    if (!t) { st.textContent = "End of the queue."; return; }
    q(".qtitle").innerHTML = `<a href="${esc(t.href)}">${esc(t.title)}</a>`;
    q(".qby").textContent = t.artist;
    q(".qart").innerHTML = art(t.href, t.title, t.cover);
    lazyCovers(q(".qart"));
    q(".qplay").textContent = "Pause";
    await streamer.play(t.chunks, (d, n) => (st.textContent = d < n ? `Buffering ${d}/${n}` : ""), t.fec).catch((e) => {
      st.textContent = `Could not play it (${e}), skipping...`;
      setTimeout(() => { if (me === gen) void go(); }, 2000);
    });
  };
  audio.onended = () => void go();
  audio.onplay = () => (q(".qplay").textContent = "Pause");
  audio.onpause = () => (q(".qplay").textContent = "Play");
  q<HTMLButtonElement>(".qplay").onclick = () => { if (!started) void go(); else if (audio.paused) void audio.play(); else audio.pause(); };
  q<HTMLButtonElement>(".qskip").onclick = () => void go();
  // stop when the page changes
  addEventListener("hashchange", () => { gen++; audio.pause(); }, { once: true });
  return go;
}

async function libraryPage() {
  app.innerHTML = `<h1>Library</h1><p class="muted">Kept on this node only: nobody else sees what you save or follow.</p><div id="lib"><p class="muted">Loading...</p></div>`;
  const l = await getLib();
  let rows: [string, DirEntry][] = [];
  try { rows = await listed(); } catch { /* directory unreachable: show what is local */ }
  const byKey = new Map(rows.map(([id, e]) => [`${id}.${e.params}`, e]));
  const fresh = rows.filter(([, e]) => followsEntry(l, e)).sort(([, a], [, b]) => b.ts - a.ts).slice(0, 24);
  const cardOf = (key: string, e?: DirEntry) => e ? card(`#/r/${key}`, key.split(".")[0], e.title, e.artist, e.cover) : `<a class="rel" href="#/r/${esc(key)}">${art(key, "?")}<b>Unlisted release</b><small>open it</small></a>`;
  $("#lib").innerHTML = `
    <div class="actions"><a class="btn primary" href="#/radio">Radio: everything</a>${l.follows.length ? `<a class="btn" href="#/radio/follows">Radio: artists you follow</a>` : ""}</div>
    <h2>Your playlists and labels</h2>
    ${l.mine.length ? `<div class="chips">${l.mine.map((c) => `<a class="chip" href="#/c/${c.id}.${c.params}">${c.kind === "label" ? "🏷" : "♫"} ${esc(c.title)}</a>`).join("")}</div>`
      : `<p class="muted">None yet. Use <b>+</b> next to a track for a playlist, or <b>+ Label</b> on a release.</p>`}
    <h2>New from artists you follow</h2>
    ${fresh.length ? `<div class="grid">${fresh.map(([id, e]) => card(`#/r/${id}.${e.params}`, id, e.title, e.artist, e.cover, ` · ${new Date(e.ts).toLocaleDateString()}`)).join("")}</div>`
      : `<p class="muted">${l.follows.length ? "Nothing listed yet." : "Follow artists from their page."}</p>`}
    ${l.follows.length ? `<div class="chips">${l.follows.map((f) => { const [pk, name] = [f.slice(0, 64), f.slice(65)]; return `<a class="chip" href="#/a/${pk}/${encodeURIComponent(name)}">${esc(name)}</a>`; }).join("")}</div>` : ""}
    <h2>Saved releases</h2>
    ${l.saved.length ? `<div class="grid">${l.saved.slice().reverse().map((k) => cardOf(k, byKey.get(k))).join("")}</div>` : `<p class="muted">Press ♡ Save on a release.</p>`}`;
  lazyCovers(app);
}

/** Endless shuffle over listed releases: everything, one creator, or the artists you follow. */
async function radioPage(filter?: string) {
  app.innerHTML = `<h1>Radio</h1><p class="muted" id="rsub">Loading the directory...</p><div id="radio"></div>`;
  const l = await getLib();
  let pool: [string, DirEntry][];
  try { pool = await listed(); } catch (e) { return void ($("#rsub").textContent = `Could not load the directory: ${e}`); }
  if (filter === "follows") pool = pool.filter(([, e]) => followsEntry(l, e));
  else if (filter) pool = pool.filter(([, e]) => e.params.startsWith(filter));
  $("#rsub").textContent = !pool.length ? "Nothing to play here yet."
    : `Shuffling ${pool.length} release${pool.length === 1 ? "" : "s"}${filter === "follows" ? " by artists you follow" : filter ? " by this creator" : ""}.`;
  if (!pool.length) return;
  const recent: string[] = [];
  const next = async (): Promise<QTrack | null> => {
    for (let tries = 0; tries < 5; tries++) {
      const fresh = pool.filter(([id]) => !recent.includes(id));
      const [id, e] = (fresh.length ? fresh : pool)[Math.floor(Math.random() * (fresh.length || pool.length))];
      recent.push(id); if (recent.length > Math.min(10, pool.length - 1)) recent.shift();
      try {
        const r = await loadRelease(id, e.params);
        if (r.meta.deleted || !r.meta.tracks.length) continue;
        const i = Math.floor(Math.random() * r.meta.tracks.length), t = r.meta.tracks[i];
        return { title: t.title, artist: `${r.meta.artist} · ${r.meta.title}`, href: `#/r/${id}.${e.params}/${i}`, cover: r.meta.cover?.addr, chunks: t.chunks, fec: t.fec };
      } catch { /* unreachable release: try another */ }
    }
    return null;
  };
  void queuePlayer($("#radio"), next)();
}

/** A playlist (tracks, played in order) or a label (a grid of releases). The owner can reorder, remove, rename, delete. */
const labelCard = (c: LabelClaim) => card(`#/c/${c.collection}.${c.params}`, c.collection, c.name, `by ${personaName(c.params.slice(0, 64)).slice(0, 12)}…`, c.avatar || undefined);

/** Every label name in the registry, A to Z. */
async function labelsPage() {
  app.innerHTML = `<h1>Labels</h1><p class="muted">Each active label name is unique; deleting a label frees its name.</p><div id="labels"><p class="muted">Loading...</p></div>`;
  let names: LabelClaim[];
  try { names = Object.values(await loadLabelNames()).filter((c) => !c.removed); }
  catch (e) { return void ($("#labels").innerHTML = `<p class="err">Could not load the labels: ${esc(String(e))}</p>`); }
  names.sort((a, b) => a.name.localeCompare(b.name));
  $("#labels").innerHTML = names.length ? `<div class="grid">${names.map(labelCard).join("")}</div>`
    : `<p class="muted">No labels yet. Open a release and press <b>+ Label</b> to start one.</p>`;
  lazyCovers(app);
}

async function collectionPage(id: string, params: string) {
  app.innerHTML = `<p class="muted">Loading...</p>`;
  let c: CollectionMeta;
  try { c = await loadCollection(id); }
  catch (e) { return void (app.innerHTML = `<p class="err">Could not load it: ${esc(String(e))}</p><p><a href="#/">← Back</a></p>`); }
  if (c.deleted) return void (app.innerHTML = `<div class="gone"><h1>Removed</h1><p class="muted">Its curator took it down.</p><a class="btn" href="#/">Back</a></div>`);
  const owner = params.slice(0, 64), yours = (await peekIdentity())?.pk === owner;
  const label = c.kind === "label";
  const labelState = label ? await loadLabelsState().catch(() => ({ names: {} as Record<string, LabelClaim> , pins: { ts: 0, map: {} as Record<string, string>, banned: [] as string[], sig: "" } })) : { names: {} as Record<string, LabelClaim>, pins: { ts: 0, map: {} as Record<string, string>, banned: [] as string[], sig: "" } };
  const names = labelState.names;
  const pins = labelState.pins;
  // this label's name claim, if it is ours and points here (labels made before the registry have none)
  const here = (k: string) => { const n = names[k]; return n && n.params === params && n.collection === id ? n : undefined; };
  const existing = names[labelKey(c.title)];
  const claim = here(labelKey(c.title)), clash = label && !claim && existing && !existing.removed ? existing : undefined;
  let avatarFile: File | undefined;
  const rels = new Map<string, ReleaseMeta | null>();
  await Promise.all([...new Set(c.items.map((i) => i.r))].map(async (r) => {
    try { const m = (await loadRelease(r, c.items.find((i) => i.r === r)!.p)).meta; rels.set(r, m.deleted ? null : m); } catch { rels.set(r, null); }
  }));
  const items = c.items.slice();
  const trackOf = (it: CollectionItem) => { const m = rels.get(it.r); return m && it.t !== undefined ? m.tracks[it.t] : undefined; };
  const draw = () => {
    $("#items").innerHTML = label
      ? `<div class="grid">${items.map((it, k) => { const m = rels.get(it.r); return `<div>${m ? card(`#/r/${it.r}.${it.p}`, it.r, m.title, m.artist, m.cover?.addr) : `<div class="muted">Unavailable release</div>`}${yours ? ownerBtns(k) : ""}</div>`; }).join("")}</div>`
      : `<ol class="tracks">${items.map((it, k) => { const m = rels.get(it.r), t = trackOf(it); return `<li>
          ${t ? `<button type="button" class="play" data-p="${k}" aria-label="Play ${esc(t.title)}">${ICON_PLAY}${ICON_PAUSE}</button>` : ""}
          <span class="tnum">${k + 1}.</span>
          <span class="tt">${t && m ? `${esc(t.title)} <small class="muted">— <a href="#/r/${it.r}.${it.p}/${it.t}">${esc(m.artist)} · ${esc(m.title)}</a></small>` : `<span class="muted">Unavailable track</span>`}</span>
          ${t ? `<small class="muted">${fmtTime(t.chunks.reduce((s, x) => s + x.ms, 0))}</small>` : ""}
          ${yours ? ownerBtns(k) : ""}</li>`; }).join("")}</ol>`;
    lazyCovers($("#items"));
    app.querySelectorAll<HTMLButtonElement>("[data-p]").forEach((b) => (b.onclick = () => { pos = +b.dataset.p!; void play?.(); }));
    app.querySelectorAll<HTMLButtonElement>("[data-mv]").forEach((b) => (b.onclick = () => {
      const [k, d] = b.dataset.mv!.split(",").map(Number);
      if (k + d < 0 || k + d >= items.length) return;
      [items[k], items[k + d]] = [items[k + d], items[k]]; draw(); dirty();
    }));
    app.querySelectorAll<HTMLButtonElement>("[data-rm]").forEach((b) => (b.onclick = () => { items.splice(+b.dataset.rm!, 1); draw(); dirty(); }));
  };
  const ownerBtns = (k: number) => `<span class="owner-btns"><button type="button" class="cbtn" data-mv="${k},-1" aria-label="Move up">↑</button><button type="button" class="cbtn" data-mv="${k},1" aria-label="Move down">↓</button><button type="button" class="cbtn" data-rm="${k}" aria-label="Remove">✕</button></span>`;
  app.innerHTML = `
    <p><a href="#/library">← Library</a></p>
    <p class="eyebrow">${label ? "Label" : "Playlist"} · curated by <a href="#/a/${owner}">${esc(personaName(owner).slice(0, 12))}…</a></p>
    ${label ? `<div id="col-avatar" style="width:120px">${art(id, c.title, claim?.avatar || undefined)}</div>` : ""}
    <h1>${esc(c.title)}</h1>
    ${clash ? `<p class="muted">The name "${esc(clash.name)}" belongs to another label, so this one is not listed under it.${yours ? " Rename it to list it." : ""}</p>` : ""}
    ${c.about ? `<p>${esc(c.about)}</p>` : ""}
    ${label ? "" : `<div id="qp"></div>`}
    ${yours ? `
      <div class="card" id="col-edit">
        <label class="field"><span>Title</span><input id="col-title" maxlength="120" value="${esc(c.title)}" /></label>
        <label class="field"><span>About</span><textarea id="col-about" rows="2" maxlength="2000">${esc(c.about ?? "")}</textarea></label>
        ${label ? `<label class="field"><span>Avatar</span><input id="col-avatar-file" type="file" accept="image/*" /></label>` : ""}
        <div class="actions"><button type="button" class="btn primary" id="col-save">Save changes</button><button type="button" class="btn danger" id="col-del">Delete</button><span class="muted" id="col-msg"></span></div>
      </div>` : ""}
    <div id="items"></div>
    <label class="field share"><span>Link to share</span><input readonly value="${esc(pageUrl(`#/c/${id}.${params}`))}" onfocus="this.select()" /></label>`;
  let pos = 0, play: (() => Promise<void>) | undefined;
  if (!label) play = queuePlayer($("#qp"), async () => {
    while (pos < items.length) {
      const it = items[pos++], m = rels.get(it.r), t = trackOf(it);
      if (m && t) return { title: t.title, artist: `${m.artist} · ${m.title}`, href: `#/r/${it.r}.${it.p}/${it.t}`, cover: m.cover?.addr, chunks: t.chunks, fec: t.fec };
    }
    return null;
  });
  const dirty = () => { const m = app.querySelector("#col-msg"); if (m) m.textContent = "Unsaved changes."; };
  draw();
  lazyCovers(app);
  if (!yours) return;
  const msg = $("#col-msg");
  const avIn = app.querySelector<HTMLInputElement>("#col-avatar-file");
  if (avIn) avIn.onchange = () => {
    avatarFile = avIn.files?.[0];
    if (avatarFile) $("#col-avatar").innerHTML = `<div class="art loaded"><img class="on" src="${URL.createObjectURL(avatarFile)}" alt="" /></div>`;
    dirty();
  };
  $<HTMLButtonElement>("#col-save").onclick = async () => {
    const title = $<HTMLInputElement>("#col-title").value.trim();
    if (!title || !items.length) return void (msg.textContent = !title ? "A title is required." : "It needs at least one item; delete it instead.");
    const key = labelKey(title), renamed = key !== labelKey(c.title), other = names[key];
    const pinned = pins.map[key];
    const pinOk = pinned === undefined || pinned === owner;
    const free = pinOk && (!other || !!here(key) || other.removed);
    // a renamed label must take a free name; an old one sharing a taken name can still be edited, unlisted
    if (label && renamed && !free) {
      const reason = !pinOk ? (pinned ? `The label name "${title}" is pinned to another curator.` : `The label name "${title}" is reserved.`) : `The label name "${other.name}" is already taken: pick another.`;
      return void (msg.textContent = reason);
    }
    msg.textContent = "Saving...";
    try {
      await updateCollection(id, params, { title, kind: c.kind, about: $<HTMLTextAreaElement>("#col-about").value.trim() || undefined, items }, c.ts);
      await saveLib((l) => l.mine.forEach((x) => { if (x.id === id) x.title = title; }));
      if (label && free) {
        msg.textContent = "Saving the label name (a few seconds)...";
        const avatar = avatarFile ? await putChunk(await makeCover(avatarFile)) : claim?.avatar ?? "";
        await claimLabel(title, id, params, avatar);
        if (renamed && claim) await claimLabel(claim.name, id, params, claim.avatar, true); // the old name stays yours, unlisted
      }
      void collectionPage(id, params);
    } catch (e) { msg.textContent = String((e as Error).message ?? e); }
  };
  $<HTMLButtonElement>("#col-del").onclick = async () => {
    if (!confirm(`Delete this ${c.kind}? The releases themselves are not touched.`)) return;
    msg.textContent = "Deleting...";
    try {
      await deleteCollection(id, params, c.ts);
      if (claim) await claimLabel(claim.name, id, params, claim.avatar, true);
      await saveLib((l) => (l.mine = l.mine.filter((x) => x.id !== id)));
      location.hash = "#/library";
    } catch (e) { msg.textContent = String((e as Error).message ?? e); }
  };
}

addEventListener("hashchange", route);
route();
