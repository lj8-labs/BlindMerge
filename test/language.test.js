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
import { pythonAdapter } from "../src/language/python.js";
import { classifyPythonPath, discoverPythonInSource } from "../src/discovery/python.js";
import { checkPythonPurity } from "../src/runner/purity-python.js";
import { extractPythonAssumptions } from "../src/extractor/extract-python.js";
import { generatePythonBattery } from "../src/battery/python.js";
import { runPythonCases } from "../src/runner/python-sandbox.js";
import { suggestPythonForResult } from "../src/guard/python.js";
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

test("the registry holds the JavaScript, TypeScript and Python adapters, and JavaScript is the default", () => {
  assert.deepEqual(registeredAdapters().map((adapter) => adapter.id), ["javascript", "typescript", "python"]);
  assert.equal(defaultAdapter, javascriptAdapter);
  assert.equal(adapterForId("javascript"), javascriptAdapter);
  assert.equal(adapterForId("typescript"), typescriptAdapter);
  assert.equal(adapterForId("python"), pythonAdapter);
});

test("adapterForFile claims the JavaScript extensions and no others", () => {
  for (const path of ["src/a.js", "src/b.mjs", "src/c.cjs", "SRC/D.JS"]) {
    assert.equal(adapterForFile(path), javascriptAdapter, path);
  }
  for (const path of ["README.md", "src/noext"]) {
    assert.equal(adapterForFile(path), null, path);
  }
  assert.equal(adapterForFile("src/b.py"), pythonAdapter);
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

// ---------------------------------------------------------------------------
// The Python adapter: equivalence with the direct Python modules
// ---------------------------------------------------------------------------

const PYTHON_SOURCE = "def add(a, b):\n    return a + b\n";
const PYTHON_TREE = [
  { path: "src/math.py", source: "def add(a, b):\n    return a + b\n\ndef stamp():\n    import time\n    return time.time()\n" },
  { path: "notes.md", source: "# notes\n" },
  { path: "tests/test_math.py", source: "def test_add():\n    pass\n" },
];

test("python adapter path classification matches the direct classifier, in adapter shape", () => {
  assert.deepEqual(pythonAdapter.extensions, [".py"]);
  for (const path of ["src/a.py", "tests/test_a.py", "src/a.js", ".venv/lib/a.py", "docs/readme.md"]) {
    const category = classifyPythonPath(path);
    assert.deepEqual(
      pythonAdapter.classifyPath(path),
      { inScope: category === null, category },
      path);
  }
});

test("python adapter discovery matches direct discovery, per file and per tree", () => {
  for (const file of PYTHON_TREE) {
    if (pythonAdapter.classifyPath(file.path).inScope) {
      assert.deepEqual(
        pythonAdapter.discoverInSource(file.path, file.source, { includeSource: true }),
        discoverPythonInSource(file.path, file.source, { includeSource: true }),
        file.path);
    }
  }
  const viaAdapter = pythonAdapter.discoverInTree(PYTHON_TREE, { includeSource: true });
  assert.equal(viaAdapter.reconciliation.ok, true);
  assert.equal(viaAdapter.filesScanned, 1);
  assert.equal(viaAdapter.functions.length, 2);
  assert.equal(viaAdapter.eligible.length, 1);
  assert.equal(viaAdapter.ineligible.length, 1);
  assert.deepEqual(
    viaAdapter.functions,
    PYTHON_TREE.filter((f) => pythonAdapter.classifyPath(f.path).inScope)
      .flatMap((f) => discoverPythonInSource(f.path, f.source, { includeSource: true }).functions));
});

test("python adapter screen, extract and values match the direct modules, and the cap is the battery's", () => {
  assert.equal(pythonAdapter.batteryCap, BATTERY_CAP);
  assert.deepEqual(pythonAdapter.screen(PYTHON_SOURCE), checkPythonPurity(PYTHON_SOURCE));
  assert.deepEqual(pythonAdapter.extract(PYTHON_SOURCE), extractPythonAssumptions(PYTHON_SOURCE));
  assert.deepEqual(pythonAdapter.values(PYTHON_SOURCE), generatePythonBattery(PYTHON_SOURCE));
  assert.deepEqual(pythonAdapter.values(PYTHON_SOURCE, { cap: 5 }), generatePythonBattery(PYTHON_SOURCE, { cap: 5 }));
});

test("python adapter execute and guard match the direct runner and suggester", async () => {
  const battery = generatePythonBattery(PYTHON_SOURCE);
  const direct = await runPythonCases(PYTHON_SOURCE, battery.cases, { timeoutMs: 5000 });
  const viaAdapter = await pythonAdapter.execute(PYTHON_SOURCE, battery.cases, { timeoutMs: 5000 });
  assert.deepEqual(viaAdapter, direct);
  assert.deepEqual(
    pythonAdapter.guard(PYTHON_SOURCE, direct, { battery }),
    suggestPythonForResult(PYTHON_SOURCE, direct, { battery }));
});

test("a Python change is found through the changed-function finder", () => {
  const base = [{ path: "src/add.py", source: "" }];
  const head = [{ path: "src/add.py", source: PYTHON_SOURCE }];
  const info = findChangedFunctions({
    baseFiles: base, headFiles: head,
    changedFiles: changedFilesBetween(base, head),
  });
  assert.equal(info.changed.length, 1);
  assert.equal(info.changed[0].name, "add");
  assert.deepEqual(info.filesConsidered, ["src/add.py"]);
});
