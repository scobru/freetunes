// Run with: node --test src/walzer.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { compileProgram, evaluate } from "walzerjs";
import { buildPrompt, EXAMPLE, extractCode, MAX_SECONDS, REFERENCE, SOUNDS } from "./walzerPrompt.ts";

const compile = (code: string) => {
  const r = compileProgram(evaluate(code));
  assert.deepEqual(r.warnings, [], code);
  for (const s of Object.values(r.sources) as { url?: string }[]) assert.ok(existsSync(new URL(`../public/walzer/${s.url}`, import.meta.url)), `${s.url} is not shipped`);
  return r.score;
};

test("the prompt's example is a valid song within the limit", () => {
  const score = compile(EXAMPLE);
  assert.ok(score.seconds > 120 && score.seconds <= MAX_SECONDS);
});

test("every sound the prompt offers is known to Walzer and shipped, over the whole range", () => {
  for (const name of Object.values(SOUNDS).join(" ").split(" "))
    compile(`export default song({ bars: 7 }, { a: note("<c1 c2 c3 c4 c5 c6 c7>*8").sound("${name}"), b: sound("<${name}:0 ${name}:1 ${name}:2 ${name}:3 ${name}:4 ${name}:5>") })`);
});

test("every method the prompt documents exists and compiles", () => {
  const methods = buildPrompt("x").split("## Methods")[1].split("## Sounds")[0];
  const args: Record<string, string> = { late: "0.1", early: "0.1", nudge: "0.01", add: "2", transpose: "2", adsr: "0.01, 0.1, 0.5, 0.2", crush: "8", vib: "5, 0.1", fm: "1, 2", phaser: "1, 0.5", tremolo: "4, 0.5", range: "0, 1", room: "0.2", delay: "0.2" };
  const names = new Set([...methods.matchAll(/\.([a-z]\w*)\(/gi)].map((m) => m[1]));
  assert.ok(names.size > 40);
  for (const n of names) {
    if (n === "range") continue; // on signals, covered by the example
    const given = methods.match(new RegExp(`\\.${n}\\(((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*)\\)`))![1];
    const numeric = /^[a-z, ]+$/i.test(given) ? args[n] ?? "0.5" : given;
    compile(`export default song({ bars: 4 }, { a: chord("<Am7 F>").sound("piano").${n}(${numeric}) })`);
  }
});

test("extractCode finds the song in an LLM's answer", () => {
  assert.equal(extractCode("Here you go:\n```js\nexport default song({}, {});\n```\nEnjoy!"), "export default song({}, {});");
  assert.equal(extractCode("```sh\nnpm i\n```\n```javascript\nsong({}, {})\n```"), "song({}, {})");
  assert.equal(extractCode("  export default song({}, {});\n"), "export default song({}, {});");
});

test("the prompt links the reference of the commit the studio is built from", () => {
  const commit = /^COMMIT=(\w+)$/m.exec(readFileSync(new URL("../../scripts/walzer-editor.sh", import.meta.url), "utf8"))![1];
  assert.ok(REFERENCE.includes(`/${commit}`));
  assert.ok(buildPrompt("").includes(REFERENCE));
});
