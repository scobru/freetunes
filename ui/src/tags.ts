// Audio file tags (ID3v2.3/2.4, also inside WAV as an "id3 " chunk, plus WAV LIST/INFO) and waveform peaks.

export interface Tags { title?: string; artist?: string; album?: string; track?: number; cover?: { data: Uint8Array; mime: string } }

const syncsafe = (b: Uint8Array, i: number) => (b[i] & 0x7f) << 21 | (b[i + 1] & 0x7f) << 14 | (b[i + 2] & 0x7f) << 7 | (b[i + 3] & 0x7f);
const be32 = (b: Uint8Array, i: number) => (b[i] << 24 | b[i + 1] << 16 | b[i + 2] << 8 | b[i + 3]) >>> 0;
const le32 = (b: Uint8Array, i: number) => (b[i] | b[i + 1] << 8 | b[i + 2] << 16 | b[i + 3] << 24) >>> 0;
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** Decode ID3 text in encoding `enc` (0 latin1, 1 UTF-16 with BOM, 2 UTF-16BE, 3 UTF-8), up to the first terminator. */
function text(b: Uint8Array, enc: number): string {
  const be = enc === 2 || (enc === 1 && b[0] === 0xfe && b[1] === 0xff); // TextDecoder does not switch on a BOM itself
  const label = enc === 0 ? "latin1" : enc === 3 ? "utf-8" : be ? "utf-16be" : "utf-16le";
  return new TextDecoder(label).decode(b).split("\0")[0].trim();
}

/** Offset just past the terminator of a string starting at `i` (2-byte terminator for UTF-16). */
function skipString(b: Uint8Array, i: number, enc: number): number {
  if (enc === 1 || enc === 2) { while (i + 1 < b.length && (b[i] || b[i + 1])) i += 2; return i + 2; }
  while (i < b.length && b[i]) i++;
  return i + 1;
}

function readId3(b: Uint8Array, tags: Tags): void {
  if (ascii(b, 0, 3) !== "ID3") return;
  const ver = b[3];
  if (ver !== 3 && ver !== 4) return; // v2.2 uses 3-letter frames: not supported
  if (b[5] & 0x80) return; // unsynchronised tag: rare, not supported
  const end = Math.min(b.length, 10 + syncsafe(b, 6));
  let i = 10;
  if (b[5] & 0x40) i += ver === 4 ? syncsafe(b, 10) : 4 + be32(b, 10); // extended header
  while (i + 10 <= end && b[i]) {
    const id = ascii(b, i, 4), size = ver === 4 ? syncsafe(b, i + 4) : be32(b, i + 4);
    const f = b.subarray(i + 10, Math.min(end, i + 10 + size));
    i += 10 + size;
    if (!f.length) continue;
    if (id === "APIC" && !tags.cover) {
      const mimeEnd = skipString(f, 1, 0);
      const mime = ascii(f, 1, mimeEnd - 2) || "image/jpeg";
      const data = f.subarray(skipString(f, mimeEnd + 1, f[0]));
      if (data.length) tags.cover = { data: data.slice(), mime: mime.includes("/") ? mime : `image/${mime.toLowerCase()}` };
      continue;
    }
    const key = ({ TIT2: "title", TPE1: "artist", TALB: "album", TRCK: "track" } as Record<string, "title" | "artist" | "album" | "track">)[id];
    if (!key) continue;
    const v = text(f.subarray(1), f[0]);
    if (!v) continue;
    if (key === "track") tags.track = parseInt(v) || undefined; // "3/12" -> 3
    else tags[key] ??= v;
  }
}

/** Read what tags a file has. Unknown formats give an empty object. */
export function readTags(b: Uint8Array): Tags {
  const tags: Tags = {};
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WAVE") {
    for (let i = 12; i + 8 <= b.length;) {
      const id = ascii(b, i, 4), n = le32(b, i + 4), body = b.subarray(i + 8, i + 8 + n);
      if (id.toLowerCase() === "id3 ") readId3(body, tags);
      if (id === "LIST" && ascii(body, 0, 4) === "INFO") {
        for (let j = 4; j + 8 <= body.length;) {
          const sid = ascii(body, j, 4), sn = le32(body, j + 4), v = text(body.subarray(j + 8, j + 8 + sn), 3);
          if (v) {
            if (sid === "INAM") tags.title ??= v;
            else if (sid === "IART") tags.artist ??= v;
            else if (sid === "IPRD") tags.album ??= v;
            else if (sid === "ITRK") tags.track ??= parseInt(v) || undefined;
          }
          j += 8 + sn + (sn & 1);
        }
      }
      i += 8 + n + (n & 1);
    }
  } else readId3(b, tags);
  return tags;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Peak level of `n` equal slices of the samples, each 0..63, as one base64url character per slice. */
export function peaksOf(channels: Float32Array[], n = 200): string {
  const len = channels[0]?.length ?? 0, out: number[] = [];
  for (let k = 0; k < n; k++) {
    let p = 0;
    for (const ch of channels) for (let s = Math.floor((k * len) / n), e = Math.floor(((k + 1) * len) / n); s < e; s += 16) p = Math.max(p, Math.abs(ch[s]));
    out.push(p);
  }
  const max = Math.max(...out) || 1;
  return out.map((p) => B64[Math.round((p / max) * 63)]).join("");
}

/** SVG path (viewBox 0 0 <peaks.length> 64) of vertical bars centred on the middle line. */
export function wavePath(peaks: string): string {
  return [...peaks].map((c, x) => {
    const h = Math.max(1, (B64.indexOf(c) / 63) * 60);
    return `M${x + 0.5} ${32 - h / 2}v${h}`;
  }).join("");
}
