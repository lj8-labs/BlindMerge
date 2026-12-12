// Language adapter tests. Run with: npm test
//
// The adapter equivalence guarantee (card 163): the JavaScript
// adapter delegates to the engine modules that already do the
// work, so every stage through the adapter produces exactly
// what the direct call produces, and a scan or PR check routed
// through the adapter (the production path since this card)
// produces exactly what the same run naming the adapter
// explicitly produces. If a stage ever drifts, these tests are
// where it shows.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  adapterForFile, adapterForId, defaultAdapter, registeredAdapters,
} from "../src/language/adapter.js";
import { javascriptAdapter } from "../src/language/javascript.js";
import { typescriptAdapter } from "../src/language/typescript.js";
import {
  classifyPath, discoverInSource, discoverInTree, IN_SCOPE_EXTENSIONS,
} from "../src/discovery/discover.js";
import { checkPurity } from "../src/runner/purity.js";
import { extractAssumptions } from "../src/extractor/extract.js";
import { generateBattery, BATTERY_CAP } from "../src/battery/generate.js";
import { runCases } from "../src/runner/sandbox.js";
import { suggestForResult } from "../src/guard/suggest.js";
import { scanTree } from "../src/scan/scan.js";
import { findChangedFunctions, changedFilesBetween } from "../src/pr/changed.js";
import { checkChangedFunctions } from "../src/pr/check.js";

const FAST = { timeoutMs: 400 };

const CALCULATE_TOTAL =
  "function calculateTotal(items, discount) {\n" +
  "  let total = 0;\n" +
  "  for (const item of items) { total += item.price * item.quantity; }\n" +
  "  return total - (total * discount) / 100;\n" +
  "}\n";

const SOURCES = [
  "function add(a, b) { return a + b; }",
  "function stamp() { return Date.now(); }",
  "function firstItem(list) { return list[0]; }",
  CALCULATE_TOTAL,
];

const TREE = [
  { path: "src/math.js", source: "\nfunction add(a, b) { return a + b; }\nfunction half(n) { return n / 2; }\nfunction stamp() { return Date.now(); }\nmodule.exports = { add, half, stamp };\n" },
  { path: "notes.md", source: "# notes\n" },
];

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

test("the registry holds the JavaScript and TypeScript adapters, and JavaScript is the default", () => {
  assert.deepEqual(registeredAdapters().map((adapter) => adapter.id), ["javascript", "typescript"]);
  assert.equal(defaultAdapter, javascriptAdapter);
  assert.equal(adapterForId("javascript"), javascriptAdapter);
  assert.equal(adapterForId("typescript"), typescriptAdapter);
  assert.equal(adapterForId("python"), null);
});

test("adapterForFile claims the JavaScript extensions and no others", () => {
  for (const path of ["src/a.js", "src/b.mjs", "src/c.cjs", "SRC/D.JS"]) {
    assert.equal(adapterForFile(path), javascriptAdapter, path);
  }
  for (const path of ["src/b.py", "README.md", "src/noext"]) {
    assert.equal(adapterForFile(path), null, path);
  }
  // A minified file is JavaScript by language and out of scope
  // by classification: the two answers are different questions.
  assert.equal(adapterForFile("dist/a.min.js"), javascriptAdapter);
  assert.equal(javascriptAdapter.classifyPath("dist/a.min.js").inScope, false);
});

// ---------------------------------------------------------------------------
// Stage by stage equivalence with the direct modules
// ---------------------------------------------------------------------------

test("adapter path classification matches discovery's, and its extensions are discovery's", () => {
  assert.deepEqual(javascriptAdapter.extensions, IN_SCOPE_EXTENSIONS);
  const paths = [
    "src/a.js", "src/a.mjs", "src/a.cjs", "src/a.ts", "src/a.test.js",
    "node_modules/x/index.js", "dist/a.js", "src/a.min.js",
    "docs/readme.md", ".git/config",
  ];
  for (const path of paths) {
    assert.deepEqual(javascriptAdapter.classifyPath(path), classifyPath(path), path);
  }
});

test("adapter discovery matches direct discovery, per file and per tree", () => {
  for (const file of TREE) {
    assert.deepEqual(
      javascriptAdapter.discoverInSource(file.path, file.source, { includeSource: true }),
      discoverInSource(file.path, file.source, { includeSource: true }),
      file.path);
  }
  assert.deepEqual(
    javascriptAdapter.discoverInTree(TREE, { includeSource: true }),
    discoverInTree(TREE, { includeSource: true }));
  assert.deepEqual(
    javascriptAdapter.discoverInTree(TREE),
    discoverInTree(TREE));
});

test("adapter screen and extract match the direct modules", () => {
  for (const source of SOURCES) {
    assert.deepEqual(javascriptAdapter.screen(source), checkPurity(source), source);
    assert.deepEqual(javascriptAdapter.extract(source), extractAssumptions(source), source);
  }
});

test("adapter values match the direct battery generator, and the cap is the battery's", () => {
  assert.equal(javascriptAdapter.batteryCap, BATTERY_CAP);
  for (const source of SOURCES) {
    const extraction = extractAssumptions(source);
    assert.deepEqual(
      javascriptAdapter.values(source, { extraction }),
      generateBattery(source, { extraction }),
      source);
    assert.deepEqual(
      javascriptAdapter.values(source, { extraction, cap: 5 }),
      generateBattery(source, { extraction, cap: 5 }),
      source);
  }
  const add = SOURCES[0];
  const extraction = extractAssumptions(add);
  assert.deepEqual(
    javascriptAdapter.values(add, { extraction, customInputs: [[1, 2]] }),
    generateBattery(add, { extraction, customInputs: [[1, 2]] }));
});

test("adapter execute and guard match the direct runner and suggester", async () => {
  const extraction = extractAssumptions(CALCULATE_TOTAL);
  const battery = generateBattery(CALCULATE_TOTAL, { extraction });
  const direct = await runCases(CALCULATE_TOTAL, battery.cases, FAST);
  const viaAdapter = await javascriptAdapter.execute(CALCULATE_TOTAL, battery.cases, FAST);
  assert.deepEqual(viaAdapter, direct);
  // The fixture has rows that did not hold (the null basket
  // throws), so the guard stage has something to work on.
  assert.ok(direct.rows.some((row) => row.status !== "held"));
  assert.deepEqual(
    javascriptAdapter.guard(CALCULATE_TOTAL, direct, { battery, extraction }),
    suggestForResult(CALCULATE_TOTAL, direct, { battery, extraction }));
});

// ---------------------------------------------------------------------------
// The routed consumers: scan and PR check
// ---------------------------------------------------------------------------

test("a scan through the default routing equals a scan naming the JavaScript adapter", async () => {
  const direct = await scanTree(TREE, { repo: "example/demo", sha: "abc123", runner: FAST });
  const routed = await scanTree(TREE, {
    repo: "example/demo", sha: "abc123", runner: FAST, adapter: javascriptAdapter,
  });
  assert.deepEqual(routed, direct);
  assert.equal(direct.state, "complete");
  assert.equal(direct.counts.scanned, 2);
});

test("a PR check through the default routing equals one naming the JavaScript adapter", async () => {
  const base = [{
    path: "src/demo.js",
    source: "function keep(x) { return x; }\nmodule.exports = { keep };\n",
  }];
  const head = [{
    path: "src/demo.js",
    source: "function keep(x) { return x; }\n" +
      "function firstItem(list) { return list[0]; }\n" +
      "module.exports = { keep, firstItem };\n",
  }];
  const info = findChangedFunctions({
    baseFiles: base, headFiles: head,
    changedFiles: changedFilesBetween(base, head),
  });
  const input = { changed: info.changed, notChanged: info.notChanged, headFiles: head };
  const direct = await checkChangedFunctions(input, { runner: FAST });
  const routed = await checkChangedFunctions(input, { runner: FAST, adapter: javascriptAdapter });
  assert.deepEqual(routed, direct);
  assert.equal(direct.outcome, "failure");
});
