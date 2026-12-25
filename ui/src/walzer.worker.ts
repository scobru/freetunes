// Renders a compiled Walzer score to stereo PCM with Walzer's WASM engine, off the main thread. The score is data
// from the sandbox (see walzer.ts): the engine checks it, and all it can reach is its own WASM memory.
export interface RenderJob {
  engine: ArrayBuffer; score: string; seconds: number; tail: number; rate: number;
  samples: { id: string; channels: Float32Array[] }[];
}
export type RenderReply = { left: Float32Array; right: Float32Array } | { error: string };

interface Engine {
  memory: WebAssembly.Memory;
  music_alloc(n: number): number;
  music_free(ptr: number, n: number): void;
  music_new(): number;
  music_sample(h: number, id: number, idLen: number, rate: number, left: number, right: number, frames: number): number;
  music_load(h: number, json: number, len: number, rate: number): number;
  music_intensity(h: number, v: number): void;
  music_finish_after(h: number, loops: number, tail: number): void;
  music_render(h: number, frames: number): number;
  music_error_ptr(h: number): number;
  music_error_len(h: number): number;
}

async function render(job: RenderJob): Promise<RenderReply> {
  const { instance } = await WebAssembly.instantiate(job.engine, {});
  const x = instance.exports as unknown as Engine;
  const h = x.music_new(), enc = new TextEncoder();
  // Copy the arguments into engine memory for one call; a non-zero result is an error the engine describes.
  const call = (parts: (Uint8Array | undefined)[], fn: (...ptr: number[]) => number) => {
    const ptrs = parts.map((b) => {
      if (!b) return 0;
      const p = x.music_alloc(b.length);
      new Uint8Array(x.memory.buffer, p, b.length).set(b);
      return p;
    });
    const failed = fn(...ptrs);
    parts.forEach((b, i) => b && x.music_free(ptrs[i], b.length));
    if (failed) throw new Error(new TextDecoder().decode(new Uint8Array(x.memory.buffer, x.music_error_ptr(h), x.music_error_len(h))));
  };
  const raw = (c?: Float32Array) => c && new Uint8Array(c.buffer, c.byteOffset, c.byteLength);
  for (const { id, channels: [l, r] } of job.samples) {
    const name = enc.encode(id);
    call([name, raw(l), raw(r)], (n, a, b) => x.music_sample(h, n, name.length, job.rate, a, b, l.length));
  }
  const json = enc.encode(job.score);
  call([json], (p) => x.music_load(h, p, json.length, job.rate));
  x.music_intensity(h, 1); // every layer plays
  x.music_finish_after(h, 1, job.tail);
  const frames = Math.floor((job.seconds + job.tail) * job.rate);
  const left = new Float32Array(frames), right = new Float32Array(frames);
  for (let at = 0; at < frames; at += 512) {
    const n = Math.min(512, frames - at);
    const block = new Float32Array(x.memory.buffer, x.music_render(h, n), n * 2);
    for (let i = 0; i < n; i++) { left[at + i] = block[i * 2]; right[at + i] = block[i * 2 + 1]; }
  }
  return { left, right };
}

self.onmessage = async (e: MessageEvent<RenderJob>) => {
  const out = await render(e.data).catch((err): RenderReply => ({ error: err instanceof Error ? err.message : String(err) }));
  self.postMessage(out, { transfer: "left" in out ? [out.left.buffer, out.right.buffer] : [] });
};
