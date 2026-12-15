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
import { csharpAdapter } from "../src/language/csharp.js";
import { javaAdapter } from "../src/language/java.js";
import { classifyCSharpPath, discoverCSharpInSource } from "../src/discovery/csharp.js";
import { checkCSharpPurity } from "../src/runner/purity-csharp.js";
import { extractCSharpAssumptions } from "../src/extractor/extract-csharp.js";
import { generateCSharpBattery } from "../src/battery/csharp.js";
import { findCSharpToolchain, runCSharpCases } from "../src/runner/csharp.js";
import { suggestCSharpForResult } from "../src/guard/csharp.js";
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

test("the registry holds the JavaScript, TypeScript, Python, C# and Java adapters, and JavaScript is the default", () => {
  assert.deepEqual(registeredAdapters().map((adapter) => adapter.id), ["javascript", "typescript", "python", "csharp", "java"]);
  assert.equal(defaultAdapter, javascriptAdapter);
  assert.equal(adapterForId("javascript"), javascriptAdapter);
  assert.equal(adapterForId("typescript"), typescriptAdapter);
  assert.equal(adapterForId("python"), pythonAdapter);
  assert.equal(adapterForId("csharp"), csharpAdapter);
  assert.equal(adapterForId("java"), javaAdapter);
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

// ---------------------------------------------------------------------------
// The C# adapter: equivalence with the direct C# modules
// ---------------------------------------------------------------------------

const CSHARP_METHOD = "public static int Add(int a, int b) { return a + b; }";
const CSHARP_DIVIDE = "public static int Divide(int a, int b) { return a / b; }";
const CSHARP_TREE = [
  { path: "src/Math.cs", source: "public class Math {\n  public static int Add(int a, int b) { return a + b; }\n  public static int Stamp() { return Environment.TickCount; }\n}\n" },
  { path: "notes.md", source: "# notes\n" },
  { path: "tests/TestMath.cs", source: "public class TestMath {\n  public static int Add(int a, int b) { return a + b; }\n}\n" },
];

const csharpToolchain = await findCSharpToolchain();
const noCSharpSdk = csharpToolchain ? false : "no .NET SDK (dotnet) found on this machine";

test("csharp adapter path classification matches the direct classifier, in adapter shape", () => {
  assert.deepEqual(csharpAdapter.extensions, [".cs"]);
  for (const path of ["src/a.cs", "tests/TestA.cs", "src/a.py", "vendor/lib/a.cs", "docs/readme.md"]) {
    const category = classifyCSharpPath(path);
    assert.deepEqual(
      csharpAdapter.classifyPath(path),
      { inScope: category === null, category },
      path);
  }
});

test("csharp adapter discovery matches direct discovery, per file and per tree", () => {
  for (const file of CSHARP_TREE) {
    if (csharpAdapter.classifyPath(file.path).inScope) {
      assert.deepEqual(
        csharpAdapter.discoverInSource(file.path, file.source, { includeSource: true }),
        discoverCSharpInSource(file.path, file.source, { includeSource: true }),
        file.path);
    }
  }
  const viaAdapter = csharpAdapter.discoverInTree(CSHARP_TREE, { includeSource: true });
  assert.equal(viaAdapter.reconciliation.ok, true);
  assert.equal(viaAdapter.filesScanned, 1);
  assert.equal(viaAdapter.functions.length, 2);
  assert.equal(viaAdapter.eligible.length, 1);
  assert.equal(viaAdapter.ineligible.length, 1);
  assert.deepEqual(
    viaAdapter.functions,
    CSHARP_TREE.filter((f) => csharpAdapter.classifyPath(f.path).inScope)
      .flatMap((f) => discoverCSharpInSource(f.path, f.source, { includeSource: true }).functions));
});

test("csharp adapter screen, extract and values match the direct modules, and the cap is the battery's", () => {
  assert.equal(csharpAdapter.batteryCap, BATTERY_CAP);
  assert.deepEqual(csharpAdapter.screen(CSHARP_METHOD), checkCSharpPurity(CSHARP_METHOD));
  assert.deepEqual(csharpAdapter.extract(CSHARP_METHOD), extractCSharpAssumptions(CSHARP_METHOD));
  assert.deepEqual(csharpAdapter.values(CSHARP_METHOD), generateCSharpBattery(CSHARP_METHOD));
  assert.deepEqual(csharpAdapter.values(CSHARP_METHOD, { cap: 5 }), generateCSharpBattery(CSHARP_METHOD, { cap: 5 }));
});

test("the C# battery is generated from the declared parameter types", () => {
  const battery = generateCSharpBattery(
    "public static string Greet(string name, int count = 3, List<int> scores, DateTime when) { return name; }",
  );
  assert.equal(battery.testable, true);
  assert.equal(battery.functionName, "Greet");
  // The literal default is the baseline for count; the other
  // baselines come from the declared types.
  assert.deepEqual(battery.baselineArgs, ["Ada Lovelace", 3, [1, 2, 3], "2026-01-15T00:00:00.000Z"]);
  const byId = new Map(battery.cases.map((entry) => [entry.id, entry]));
  assert.equal(byId.get("Greet:standard:name:empty").inputClass, "empty-string");
  assert.deepEqual(byId.get("Greet:standard:count:huge").args, ["Ada Lovelace", 2147483647, [1, 2, 3], "2026-01-15T00:00:00.000Z"]);
  assert.equal(byId.get("Greet:standard:scores:empty").inputClass, "empty-list");
  assert.deepEqual(byId.get("Greet:standard:when:null").args, ["Ada Lovelace", 3, [1, 2, 3], null]);
  // No probe is generated that the declared type cannot be
  // stressed with: an int parameter gets no NaN probe.
  assert.equal(byId.has("Greet:standard:count:nan"), false);
  assert.equal(battery.counts.targeted, 0);
});

test("csharp adapter execute and guard match the direct runner and suggester", { skip: noCSharpSdk }, async () => {
  const battery = generateCSharpBattery(CSHARP_DIVIDE);
  const direct = await runCSharpCases(CSHARP_DIVIDE, "Divide", battery.cases, { timeoutMs: 10000 });
  const viaAdapter = await csharpAdapter.execute(CSHARP_DIVIDE, battery.cases, { timeoutMs: 10000 });
  assert.deepEqual(viaAdapter, direct);
  assert.deepEqual(
    csharpAdapter.guard(CSHARP_DIVIDE, direct, { battery }),
    suggestCSharpForResult(CSHARP_DIVIDE, direct, { battery }));
  // The divide-by-zero row broke, and the guard stage offers the
  // zero guard for it in C# syntax.
  const suggestions = suggestCSharpForResult(CSHARP_DIVIDE, direct, { battery });
  assert.deepEqual(
    suggestions.suggestions.map((entry) => entry.guard),
    ["if (b == 0) return 0;"]);
});

test("the C# empty-list guard names the count member the declared shape carries", () => {
  // A fabricated broke empty probe per declared shape: the
  // suggester reads the shape from the source, so no SDK run
  // is needed to pin which member the offered line names.
  const suggestFor = (source, functionName, param) => {
    const battery = generateCSharpBattery(source);
    const result = {
      functionName,
      rows: [
        { caseId: `${functionName}:standard:baseline`, assumption: "", status: "held", value: 0 },
        { caseId: `${functionName}:standard:${param}:empty`, assumption: "Standard battery probe", status: "broke" },
      ],
    };
    return suggestCSharpForResult(source, result, { battery });
  };
  // An array carries Length.
  const fromArray = suggestFor(
    "public static int Total(int[] numbers) { return numbers[0]; }", "Total", "numbers");
  assert.deepEqual(
    fromArray.suggestions.map((entry) => entry.guard),
    ["if (numbers.Length == 0) return 0;"]);
  // A List<T> carries Count; the Length line would not compile
  // against it.
  const fromList = suggestFor(
    "public static int First(List<int> numbers) { return numbers[0]; }", "First", "numbers");
  assert.deepEqual(
    fromList.suggestions.map((entry) => entry.guard),
    ["if (numbers.Count == 0) return 0;"]);
  // A nullable-wrapped list is guarded the way the list itself
  // is.
  const fromNullableList = suggestFor(
    "public static int First(List<int>? numbers) { return numbers[0]; }", "First", "numbers");
  assert.deepEqual(
    fromNullableList.suggestions.map((entry) => entry.guard),
    ["if (numbers.Count == 0) return 0;"]);
  // IEnumerable<T> carries neither member (only LINQ's Count()
  // method reaches it), so it is offered no guard rather than
  // a line naming a member the type does not have.
  const fromEnumerable = suggestFor(
    "public static int Total(IEnumerable<int> numbers) { int total = 0; foreach (int n in numbers) { total += n; } return total; }",
    "Total", "numbers");
  assert.deepEqual(fromEnumerable.suggestions, []);
  assert.equal(fromEnumerable.withoutSuggestion.length, 1);
  assert.match(fromEnumerable.withoutSuggestion[0].reason, /no guard offered/);
  assert.equal(
    fromEnumerable.counts.broke,
    fromEnumerable.counts.suggested + fromEnumerable.counts.withoutSuggestion);
});

test("a C# change is found through the changed-function finder", () => {
  const source = "public class Calc {\n  public static int Add(int a, int b) { return a + b; }\n}\n";
  const base = [{ path: "src/Calc.cs", source: "" }];
  const head = [{ path: "src/Calc.cs", source }];
  const info = findChangedFunctions({
    baseFiles: base, headFiles: head,
    changedFiles: changedFilesBetween(base, head),
  });
  assert.equal(info.changed.length, 1);
  assert.equal(info.changed[0].name, "Add");
  assert.deepEqual(info.filesConsidered, ["src/Calc.cs"]);
});

test("an end-to-end scan of a small C# tree runs through the registered adapter", { skip: noCSharpSdk }, async () => {
  const tree = [
    { path: "src/Math.cs", source: "public class Math {\n  public static int Divide(int a, int b) { return a / b; }\n  public static int Stamp() { return Environment.TickCount; }\n}\n" },
    { path: "notes.md", source: "# notes\n" },
    { path: "tests/TestMath.cs", source: "public class TestMath {\n  public static int Add(int a, int b) { return a + b; }\n}\n" },
  ];
  const result = await scanTree(tree, {
    repo: "example/demo", sha: "abc123", adapter: csharpAdapter, runner: { timeoutMs: 10000 },
  });
  assert.equal(result.state, "complete");
  assert.equal(result.files.scanned, 1);
  assert.equal(result.files.skipped.length, 2);
  assert.equal(result.counts.discovered, 2);
  assert.equal(result.counts.eligible, 1);
  assert.equal(result.counts.scanned, 1);
  assert.equal(result.scanned[0].name, "Divide");
  // Nine battery inputs; the two null probes could not run
  // against int parameters, and divide-by-zero broke.
  assert.equal(result.totals.inputs, 9);
  assert.equal(result.totals.assumptionsTested, 7);
  assert.equal(result.totals.assumptionsBroke, 1);
  const zeroRow = result.scanned[0].rows.find((row) => row.caseId === "Divide:standard:b:zero");
  assert.equal(zeroRow.status, "broke");
  assert.equal(zeroRow.guard, "if (b == 0) return 0;");
});
