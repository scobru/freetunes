/**
 * Read a ZIP archive (a TuneCamp export, a Bandcamp download) into Files, from its central directory.
 * shortcut: no ZIP64 or encryption, enough for album downloads under 4 GB; add them if real archives need it.
 */
export async function unzip(bytes: Uint8Array): Promise<File[]> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("Not a ZIP file");
  const files: File[] = [];
  for (let i = 0, p = v.getUint32(end + 16, true); i < v.getUint16(end + 10, true); i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error("Damaged ZIP file");
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true), nameLen = v.getUint16(p + 28, true);
    const local = v.getUint32(p + 42, true), path = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    if (path.endsWith("/") || path.startsWith("__MACOSX/")) continue;
    // sizes come from the central directory: local headers may defer them to a data descriptor
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const raw = bytes.slice(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`"${path}" uses an unsupported compression`);
    const data = method === 0 ? raw : new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
    files.push(new File([data], path.split("/").pop()!));
  }
  return files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
