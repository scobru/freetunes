// Turns a pasted Walzer song (https://github.com/DominikScholz/walzer) into audio. The code comes from the person's
// LLM, so it is untrusted: it runs only in a sandbox that has no network, no storage and no access to this page (which
// can sign as the persona). What comes back is a score, plain data, and only the rendered audio is ever published.
import RenderWorker from "./walzer.worker?worker&inline"; // inline: Freenet's opaque origin may not load a worker by URL
import type { RenderJob, RenderReply } from "./walzer.worker";
import { MAX_SECONDS } from "./walzerPrompt";
// By path: the package exports neither its bundle nor its engine as files.
import libUrl from "../node_modules/walzerjs/dist-lib/index.js?url";
import engineUrl from "../node_modules/walzerjs/public/engine/music-engine.wasm?url";

const RATE = 44100, TAIL = 8;
const COMPILE_MS = 10_000, RENDER_MS = 180_000;

const get = async (url: string) => {
  const r = await fetch(new URL(url, document.baseURI));
  if (!r.ok) throw new Error(`Could not load ${url} (${r.status}).`);
  return r;
};

interface Compiled { score: any; files: [id: string, url: string][]; warnings: string[]; error?: string }

// Appended to Walzer's bundle, so its functions are in scope. Runs in a worker inside the sandboxed frame.
const COMPILE = `
onmessage = ({ data }) => {
  try {
    const r = compileProgram(evaluate(data));
    postMessage({ score: r.score, files: Object.entries(r.sources).map(([id, s]) => [id, s.bundled ? s.url : ""]), warnings: r.warnings });
  } catch (e) { postMessage({ error: String((e && e.message) || e) }); }
};`;
const FRAME = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:">
<script>onmessage = ({ data }) => {
  const w = new Worker(URL.createObjectURL(new Blob([data.lib], { type: "text/javascript" })));
  w.onmessage = (e) => parent.postMessage(e.data, "*");
  w.onerror = (e) => parent.postMessage({ error: e.message || "The song could not run." }, "*");
  w.postMessage(data.code);
};</script>`;

async function compile(code: string): Promise<Compiled> {
  // A classic script: browsers refuse a module worker from the sandbox's opaque origin. So no import.meta, no export.
  const lib = (await (await get(libUrl)).text())
    .replaceAll("import.meta.url", '"https://walzer.invalid/"').replaceAll("import.meta.env", "undefined")
    .replace(/^export \{[^}]*\};?\s*$/m, "") + COMPILE;
  const frame = document.createElement("iframe");
  frame.sandbox.add("allow-scripts"); // and nothing else: an opaque origin of its own
  frame.hidden = true;
  frame.srcdoc = FRAME;
  let onMessage: (e: MessageEvent) => void, timer = 0;
  try {
    return await new Promise<Compiled>((resolve, reject) => {
      onMessage = (e) => { if (e.source === frame.contentWindow) resolve(e.data); };
      addEventListener("message", onMessage);
      timer = window.setTimeout(() => reject(new Error("The song took too long to compile. It may contain an endless loop.")), COMPILE_MS);
      frame.onload = () => frame.contentWindow!.postMessage({ lib, code }, "*");
      document.body.append(frame);
    });
  } finally {
    clearTimeout(timer);
    removeEventListener("message", onMessage!);
    frame.remove(); // also ends its worker
  }
}

export interface RenderedSong { title: string; audio: AudioBuffer; warnings: string[] }

/** Compile and render a song. Throws an Error whose message is meant for the person (and their LLM). */
export async function renderSong(code: string, step: (msg: string) => void): Promise<RenderedSong> {
  step("Reading the song...");
  // Everything in `c` was made by untrusted code: check what is used here, the engine checks the score.
  const c = await compile(code);
  if (typeof c?.error === "string") throw new Error(c.error.slice(0, 500));
  const score = c?.score, seconds = Number(score?.seconds);
  if (!(seconds > 0) || !Array.isArray(c.files)) throw new Error("The code did not produce a song.");
  if (seconds > MAX_SECONDS) throw new Error(`The song lasts ${Math.round(seconds)} seconds; the limit is ${MAX_SECONDS}. Use fewer bars.`);

  step("Loading the sounds...");
  const ctx = new OfflineAudioContext(2, 1, RATE), missing: string[] = [];
  const samples = (await Promise.all(c.files.map(async ([id, url]) => {
    const file = /^audio\/[\w-]+\.flac$/.test(String(url)) ? await get(`walzer/${url}`).catch(() => null) : null;
    if (!file) { missing.push(String(score.assets?.[id]?.name ?? id).slice(0, 60)); return null; }
    const pcm = await ctx.decodeAudioData(await file.arrayBuffer());
    return { id: String(id), channels: [...Array(Math.min(2, pcm.numberOfChannels))].map((_, i) => pcm.getChannelData(i).map((v) => Math.max(-1, Math.min(1, v)))) }; // resampling overshoots 1, which the engine refuses
  }))).filter((s) => s !== null);
  if (missing.length) throw new Error(`These sounds are not available in FreeTunes: ${[...new Set(missing)].join(", ")}.`);
  for (const s of samples) Object.assign(score.assets[s.id], { sampleRate: RATE, frames: s.channels[0].length, channels: s.channels.length });

  step("Rendering the audio...");
  const job: RenderJob = { engine: await (await get(engineUrl)).arrayBuffer(), score: JSON.stringify(score), seconds, tail: TAIL, rate: RATE, samples };
  const worker = new RenderWorker();
  let timer = 0;
  const out = await new Promise<RenderReply>((resolve, reject) => {
    timer = window.setTimeout(() => reject(new Error("The song took too long to render. Use fewer tracks or bars.")), RENDER_MS);
    worker.onmessage = (e) => resolve(e.data);
    worker.onerror = (e) => reject(new Error(e.message || "The renderer failed."));
    worker.postMessage(job);
  }).finally(() => { clearTimeout(timer); worker.terminate(); });
  if ("error" in out) throw new Error(out.error);

  let end = out.left.length; // cut the silence after the last echo
  while (end > 0 && Math.abs(out.left[end - 1]) < 5e-4 && Math.abs(out.right[end - 1]) < 5e-4) end--;
  if (!end) throw new Error("The song is silent.");
  const audio = new AudioBuffer({ length: end, numberOfChannels: 2, sampleRate: RATE });
  audio.copyToChannel(out.left.subarray(0, end) as Float32Array<ArrayBuffer>, 0);
  audio.copyToChannel(out.right.subarray(0, end) as Float32Array<ArrayBuffer>, 1);
  const warnings = Array.isArray(c.warnings) ? c.warnings.slice(0, 20).map((w) => String(w).slice(0, 300)) : [];
  return { title: String(score.title || "Untitled").slice(0, 120), audio, warnings };
}
