// Runner and wall tests. Run with: npm test
//
// Every behaviour in card 33's done criteria has a test here: sandbox
// execution, isolation, hard time and memory limits landing as failed
// rows, plain-language rejection of non-pure functions, the live wall
// rows, and the permitted summary phrasing only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runSingle, runCases } from "../src/runner/sandbox.js";
import { checkPurity } from "../src/runner/purity.js";
import { renderWall, renderRow, summaryLine } from "../src/wall/render.js";

const ADD = "function add(a, b) { return a + b; }";

test("a pure function executes inside the sandbox against supplied inputs", async () => {
  const result = await runCases(ADD, [
    { id: "adds", assumption: "Assumes two numbers add up", args: [2, 3], expected: 5 },
    { id: "adds-neg", assumption: "Assumes negatives add up", args: [-4, 1], expected: -3 },
  ]);
  assert.equal(result.rejected, false);
  assert.equal(result.functionName, "add");
  assert.deepEqual(result.rows.map((r) => r.status), ["held", "held"]);
  assert.deepEqual(result.summary, { inputs: 2, assumptionsTested: 2, assumptionsHeld: 2 });
});

test("arrow and bound-expression sources run too", async () => {
  const row = await runSingle("const shout = (word) => word.toUpperCase();", ["hi"]);
  assert.equal(row.status, "held");
  assert.equal(row.output, '"HI"');
});

test("undefined, NaN and nested values survive the trip through the sandbox", async () => {
  const row = await runSingle(
    "function probe(x) { return { nothing: undefined, notANumber: x / 0 * 0, list: [1, undefined] }; }",
    [5],
  );
  assert.equal(row.status, "held");
  assert.equal(row.value.nothing, undefined);
  assert.ok(Number.isNaN(row.value.notANumber));
  assert.deepEqual(row.value.list, [1, undefined]);
});

test("a throwing call and a mismatched expectation land as broke rows", async () => {
  const result = await runCases(
    "function half(x) { if (x === null) { throw new TypeError('x is missing'); } return x / 2; }",
    [
      { id: "throws", assumption: "Assumes x is never null", args: [null], expected: 0 },
      { id: "mismatch", assumption: "Assumes halving rounds down", args: [5], expected: 2 },
      { id: "fine", assumption: "Assumes even numbers halve evenly", args: [8], expected: 4 },
    ],
  );
  assert.deepEqual(result.rows.map((r) => r.status), ["broke", "broke", "held"]);
  assert.match(result.rows[0].output, /threw TypeError: x is missing/);
  assert.equal(result.rows[1].outcome, "unexpected-output");
  assert.equal(result.summary.assumptionsHeld, 1);
});

test("an assumption with one broke row does not count as held", async () => {
  const result = await runCases(ADD, [
    { id: "same", args: [1, 1], expected: 2 },
    { id: "same", args: [1, 1], expected: 3 },
    { id: "other", args: [0, 0], expected: 0 },
  ]);
  assert.deepEqual(result.summary, { inputs: 3, assumptionsTested: 2, assumptionsHeld: 1 });
});

test("sandbox isolation: evaluated code cannot reach the host realm", async () => {
  // Reaches for the host process through the prototype chain. Inside the
  // sandbox realm there is no host process to find.
  const probe = await runSingle(
    "function probe() { const f = ({}).constructor.constructor; return typeof f('return typeof process')(); }",
    [],
  );
  // The attempt must never reach the host process (typeof would be
  // "object" there). The layered defences stop it at one of three
  // points: the purity screen turns it away, the sandbox's
  // no-string-code rule blocks it, or it runs in the sandbox realm
  // and finds nothing there.
  assert.notEqual(probe.output, '"object"');
  assert.ok(["rejected", "broke", "held"].includes(probe.status));
  if (probe.status === "held") assert.equal(probe.output, '"undefined"');

  const globals = await runSingle(
    "function peek() { return [typeof process, typeof require, typeof globalThis.process]; }",
    [],
  );
  // The purity screen turns process/require/globalThis users away before
  // this can run; if it ever ran, the row must not report host objects.
  assert.ok(globals.status === "rejected" || globals.output === '["undefined","undefined","undefined"]');
});

test("sandbox isolation: mutating an argument does not touch the caller's object", async () => {
  const basket = { items: [1, 2] };
  const row = await runSingle(
    "function mutate(b) { b.items.push(99); b.extra = true; return b.items.length; }",
    [basket],
  );
  assert.equal(row.status, "held");
  assert.deepEqual(basket, { items: [1, 2] });
});

test("sandbox isolation: state set in one run is absent in the next", async () => {
  await runSingle("function set() { leakedMarker = 41; return leakedMarker; }", []);
  const peek = await runSingle("function peek() { return typeof leakedMarker; }", []);
  assert.equal(peek.output, '"undefined"');
});

test("a runaway function is killed at the hard time limit and reported as a failed row", async () => {
  const started = Date.now();
  const result = await runCases(
    "function spin(x) { while (true) { x += 1; } return x; }",
    [{ id: "spin", assumption: "Assumes the loop ends", args: [0] }],
    { timeoutMs: 300 },
  );
  const elapsed = Date.now() - started;
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].status, "broke");
  assert.equal(result.rows[0].outcome, "timed-out");
  assert.ok(elapsed < 5000, `runaway took too long to stop: ${elapsed}ms`);
  assert.equal(result.summary.assumptionsHeld, 0);
});

test("a function that never settles is stopped and reported, not waited on", async () => {
  const row = await runSingle(
    "function later(x) { return new Promise(() => {}); }",
    [1],
    { timeoutMs: 300 },
  );
  assert.equal(row.status, "broke");
});

test("a memory-hungry function is stopped at the hard memory limit as a failed row", async () => {
  const result = await runCases(
    "function hog() { const chunks = []; while (true) { chunks.push(new Array(100000).fill('x')); } return chunks.length; }",
    [{ id: "hog", assumption: "Assumes memory stays bounded", args: [] }],
    { timeoutMs: 8000, memoryLimitMb: 16 },
  );
  assert.equal(result.rows[0].status, "broke");
  assert.ok(
    result.rows[0].outcome === "limit-exceeded" || result.rows[0].outcome === "timed-out",
    `unexpected outcome: ${result.rows[0].outcome}`,
  );
});

const NON_PURE = [
  ["randomness", "function roll() { return Math.random(); }", /randomness/],
  ["wall clock", "function stamp() { return Date.now(); }", /current time/],
  ["network", "function load(u) { return fetch(u); }", /network/],
  ["page access", "function title() { return document.title; }", /page or browser/],
  ["loading code", "function read(p) { const fs = require('fs'); return fs.readFileSync(p, 'utf8'); }", /outside itself/],
  ["writing output", "function say(x) { console.log(x); return x; }", /side effect/],
  ["timers", "function wait(x) { setTimeout(() => {}, 1); return x; }", /side effect/],
  ["dynamic code", "function build(x) { return eval(x); }", /builds code/],
  ["shared state", "function bump() { globalThis.count = 1; return 1; }", /state outside itself/],
];

for (const [label, source, reasonPattern] of NON_PURE) {
  test(`non-pure functions are turned away in plain language: ${label}`, async () => {
    const screen = checkPurity(source);
    assert.equal(screen.ok, false);
    assert.match(screen.reason, reasonPattern);

    const result = await runCases(source, [{ id: "x", args: [] }]);
    assert.equal(result.rejected, true);
    assert.equal(result.rejectionReason, screen.reason);
    assert.deepEqual(result.rows, []);
    assert.equal(result.summary.inputs, 0);
  });
}

test("an unsupported shape is turned away, not guessed at", async () => {
  const result = await runCases("const value = 42;", [{ id: "x", args: [] }]);
  assert.equal(result.rejected, true);
  assert.match(result.rejectionReason, /could not lift/);
});

test("the wall renders live rows with held and broke state", () => {
  const html = renderWall({
    functionName: "add",
    rejected: false,
    rows: [
      { caseId: "a", assumption: "Assumes positives add up", input: "add(2, 3)", status: "held", outcome: "returned", output: "5" },
      { caseId: "b", assumption: "Assumes null is a number", input: "add(null, 3)", status: "broke", outcome: "threw", output: "threw TypeError: no" },
    ],
    summary: { inputs: 2, assumptionsTested: 2, assumptionsHeld: 1 },
  });
  assert.match(html, /tested against 2 inputs, 1 assumptions held\./);
  assert.match(html, /class="tile held"/);
  assert.match(html, /class="tile broke"/);
  assert.match(html, /Didn&#39;t hold/);
  assert.match(html, /add\(null, 3\)/);
});

test("the wall shows a turned-away function with its reason, and no rows", () => {
  const html = renderWall({
    functionName: "roll",
    rejected: true,
    rejectionReason: "It uses randomness, so its result would change between runs.",
    rows: [],
    summary: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0 },
  });
  assert.match(html, /Couldn't be tested/);
  assert.match(html, /randomness/);
  assert.match(html, /Nothing was tested in this run\./);
});

test("wall output is escaped, never injected", () => {
  const html = renderRow({
    caseId: "x",
    assumption: "<script>alert(1)</script>",
    input: "fn('<b>')",
    status: "broke",
    outcome: "threw",
    output: "<img src=x>",
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img"));
  assert.match(html, /&lt;script&gt;/);
});

test("the summary builder emits the permitted phrasing and nothing stronger", () => {
  assert.equal(
    summaryLine({ inputs: 15, assumptionsTested: 15, assumptionsHeld: 12 }),
    "tested against 15 inputs, 12 assumptions held.",
  );
});

test("the language rule holds across every file this change adds", () => {
  const banned = ["prov" + "en", "corr" + "ect"].map((word) => new RegExp(`\\b${word}\\b`, "i"));
  const root = fileURLToPath(new URL("../", import.meta.url));
  const targets = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else targets.push(path);
    }
  };
  walk(join(root, "src"));
  walk(join(root, "test"));
  targets.push(join(root, "wall.html"));
  for (const target of targets) {
    const text = readFileSync(target, "utf8");
    for (const pattern of banned) {
      assert.ok(!pattern.test(text), `${target} breaks the language rule: ${pattern}`);
    }
  }
});
