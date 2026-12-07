// Scan orchestration tests. Run with: npm test
//
// Covers the §4 acceptance behaviour: a function counts as scanned
// only when the full engine ran on it (S1); bounds label a scan
// partial and list what was left out (S2/S3); the full accounting
// reconciles exactly or the scan is failed (S4/S5); a repo with no
// eligible functions produces the S6 state; re-running at the same
// SHA reproduces the same result (S3e); and every result carries
// its repo and SHA label (S8). The scan corpus end-to-end test
// runs when the corpus is present on disk and skips
// otherwise — the corpus is a local fixture (§2 C6), not part of
// this repo.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  scanTree, scanSummaryLine, checkScanReconciliation, NOT_SCANNED, SCAN_LIMITS,
} from "../src/scan/scan.js";
import { readLocalTree } from "../src/discovery/walk-local.js";

const FAST = { timeoutMs: 400 };

const MATH_TREE = [
  { path: "src/math.js", source: `
function add(a, b) { return a + b; }
function half(n) { return n / 2; }
function stamp() { return Date.now(); }
module.exports = { add, half, stamp };
` },
  { path: "notes.md", source: "# notes\n" },
];

test("a scan runs the full engine per eligible function and reconciles", async () => {
  const scan = await scanTree(MATH_TREE, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.equal(scan.state, "complete");
  assert.equal(scan.complete, true);
  assert.equal(scan.partial, false);
  // S8: the result is labelled with the repo and the exact SHA.
  assert.equal(scan.repo, "example/demo");
  assert.equal(scan.sha, "abc123");
  assert.equal(scan.label, "example/demo @ abc123");
  // S4/S5 accounting.
  assert.deepEqual(
    { d: scan.counts.discovered, e: scan.counts.eligible, i: scan.counts.ineligible,
      s: scan.counts.scanned, n: scan.counts.notScanned },
    { d: 3, e: 2, i: 1, s: 2, n: 0 });
  assert.equal(scan.reconciliation.ok, true);
  assert.equal(scan.files.walked, 2);
  assert.equal(scan.files.scanned, 1);
  assert.equal(scan.files.skipped.length, 1);
  assert.equal(scan.files.skippedByCategory["not JavaScript"], 1);
  // The ineligible function is listed with its reason, never run.
  assert.equal(scan.ineligible.length, 1);
  assert.equal(scan.ineligible[0].name, "stamp");
  assert.match(scan.ineligible[0].reason, /wall clock/);
  // Per-function results carry battery, rows and the summary line.
  const add = scan.scanned.find((f) => f.name === "add");
  assert.ok(add.battery.total > 0);
  assert.equal(add.battery.cap, 24);
  assert.equal(add.rows.length, add.battery.total);
  assert.equal(add.summary.inputs, add.rows.length);
  assert.match(add.summaryLine, /^tested against \d+ inputs, /);
  assert.ok(add.assumptions.length > 0);
  assert.ok(add.assumptions.every((a) => typeof a.held === "boolean"));
  // Totals are plain sums over the scanned functions.
  assert.equal(scan.totals.inputs,
    scan.scanned.reduce((sum, f) => sum + f.summary.inputs, 0));
  assert.equal(scan.totals.assumptionsHeld + scan.totals.assumptionsBroke,
    scan.totals.assumptionsTested);
  assert.equal(scan.summaryLine, scanSummaryLine(scan.totals));
});

test("execution context: frozen tables, sibling helpers and local requires are included", async () => {
  const files = [
    { path: "pkg/src/helpers.js", source:
      "function round2(n) { return Math.round(n * 100) / 100; }\nmodule.exports = { round2 };\n" },
    { path: "pkg/src/mixed.js", source: `
var round2 = require("./helpers").round2;
const CAP = Object.freeze({ max: 10 });
function clampPositive(n) { return n < 0 ? 0 : n; }
function clampToCap(n) { return n > CAP.max ? CAP.max : n; }
var legacyDiscount = function (price, amountOff) { return round2(clampPositive(price - amountOff)); };
exports.legacyDiscount = legacyDiscount;
module.exports = { clampToCap };
` },
  ];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.equal(scan.state, "complete");
  const discount = scan.scanned.find((f) => f.name === "legacyDiscount");
  assert.deepEqual(discount.support.included, [
    "clampPositive (pkg/src/mixed.js)", "round2 (pkg/src/helpers.js)",
  ]);
  assert.ok(discount.rows.some((r) => r.status === "held"));
  assert.ok(!discount.rows.some((r) => /is not defined/.test(r.output)));
  const capped = scan.scanned.find((f) => f.name === "clampToCap");
  assert.deepEqual(capped.support.included, ["CAP (pkg/src/mixed.js)"]);
  assert.ok(capped.rows.some((r) => r.status === "held"));
});

test("the function bound stops at the bound, labels the scan partial and lists what was left out", async () => {
  const files = [{ path: "src/many.js", source: `
function one(a) { return a + 1; }
function two(a) { return a + 2; }
function three(a) { return a + 3; }
module.exports = { one, two, three };
` }];
  const scan = await scanTree(files, {
    repo: "example/demo", sha: "abc123", maxFunctions: 2, runner: FAST,
  });
  assert.equal(scan.state, "partial");
  assert.equal(scan.partial, true);
  assert.equal(scan.complete, false);
  assert.deepEqual(scan.scanned.map((f) => f.name), ["one", "two"]);
  assert.deepEqual(scan.notScanned, [
    { name: "three", file: "src/many.js", line: 4, reason: NOT_SCANNED.bound },
  ]);
  assert.equal(scan.reconciliation.ok, true);
  assert.ok(scan.partialReasons.includes(NOT_SCANNED.bound));
});

test("a fixture past the real function bound stops at 200, labelled partial, listing the untested", async () => {
  const names = [];
  const declarations = [];
  for (let i = 0; i < 205; i += 1) {
    names.push(`fn${i}`);
    declarations.push(`function fn${i}(x) { return x + ${i}; }`);
  }
  const files = [{ path: "src/big.js", source:
    `${declarations.join("\n")}\nmodule.exports = { ${names.join(", ")} };\n` }];
  const scan = await scanTree(files, {
    repo: "example/demo", sha: "abc123", batteryCap: 1, runner: FAST,
  });
  assert.equal(scan.counts.eligible, 205);
  assert.equal(scan.counts.scanned, 200);
  assert.equal(scan.counts.notScanned, 5);
  assert.ok(scan.notScanned.every((f) => f.reason === NOT_SCANNED.bound));
  assert.deepEqual(scan.notScanned.map((f) => f.name),
    ["fn200", "fn201", "fn202", "fn203", "fn204"]);
  assert.equal(scan.state, "partial");
  assert.equal(scan.reconciliation.ok, true);
});

test("a maxFunctions override above the ceiling is hard-clamped to 200 (S3b)", async () => {
  const names = [];
  const declarations = [];
  for (let i = 0; i < 205; i += 1) {
    names.push(`fn${i}`);
    declarations.push(`function fn${i}(x) { return x + ${i}; }`);
  }
  const files = [{ path: "src/big.js", source:
    `${declarations.join("\n")}\nmodule.exports = { ${names.join(", ")} };\n` }];
  const scan = await scanTree(files, {
    repo: "example/demo", sha: "abc123", maxFunctions: 500, batteryCap: 1, runner: FAST,
  });
  assert.equal(scan.bounds.maxFunctions, 200);
  assert.equal(scan.counts.eligible, 205);
  assert.equal(scan.counts.scanned, 200);
  assert.equal(scan.counts.notScanned, 5);
  assert.equal(scan.state, "partial");
  assert.equal(scan.reconciliation.ok, true);
});

test("the file bound counts files beyond it as not walked and labels the scan partial", async () => {
  const files = [
    { path: "a.js", source: "function a(x) { return x; }\nmodule.exports = { a };\n" },
    { path: "b.js", source: "function b(x) { return x; }\nmodule.exports = { b };\n" },
    { path: "c.js", source: "function c(x) { return x; }\nmodule.exports = { c };\n" },
  ];
  const scan = await scanTree(files, {
    repo: "example/demo", sha: "abc123", maxFiles: 2, runner: FAST,
  });
  assert.equal(scan.files.notWalked, 1);
  assert.equal(scan.state, "partial");
  assert.equal(scan.counts.discovered, 2);
  assert.equal(scan.reconciliation.ok, true);
});

test("the whole-scan time limit records the remaining functions and labels the scan partial", async () => {
  const scan = await scanTree(MATH_TREE, {
    repo: "example/demo", sha: "abc123", timeLimitMs: 0, runner: FAST,
  });
  assert.equal(scan.state, "partial");
  assert.equal(scan.counts.scanned, 0);
  assert.equal(scan.counts.notScanned, 2);
  assert.ok(scan.notScanned.every((f) => f.reason === NOT_SCANNED.timeLimit));
  assert.equal(scan.reconciliation.ok, true);
  assert.equal(scan.summaryLine, null);
});

test("a function whose every input times out in the sandbox is not scanned, with the S4 reason", async () => {
  const files = [{ path: "src/loop.js", source: `
function spin(n) { let x = 0; while (true) { x += 1; } return x; }
module.exports = { spin };
` }];
  const scan = await scanTree(files, {
    repo: "example/demo", sha: "abc123", batteryCap: 3, runner: { timeoutMs: 120 },
  });
  assert.equal(scan.counts.scanned, 0);
  assert.equal(scan.notScanned.length, 1);
  assert.equal(scan.notScanned[0].reason, NOT_SCANNED.timedOut);
  assert.equal(scan.reconciliation.ok, true);
});

test("a repo with no eligible functions produces the S6 state, not a summary line", async () => {
  const files = [
    { path: "src/io.js", source: `
function stamp() { return Date.now(); }
function pickRandom(list) { return list[Math.floor(Math.random() * list.length)]; }
module.exports = { stamp, pickRandom };
` },
    { path: "README.md", source: "text\n" },
  ];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.equal(scan.state, "no testable functions found");
  assert.equal(scan.summaryLine, null);
  assert.equal(scan.counts.eligible, 0);
  assert.equal(scan.counts.ineligible, 2);
  assert.ok(scan.ineligible.every((f) => typeof f.reason === "string" && f.reason.length > 0));
  assert.equal(scan.reconciliation.ok, true);
});

test("zero eligible in the walked portion is partial, not S6, when files were left unwalked", async () => {
  const files = [
    { path: "a.js", source: "function stamp() { return Date.now(); }\nmodule.exports = { stamp };\n" },
    { path: "b.js", source: "function b(x) { return x; }\nmodule.exports = { b };\n" },
  ];
  // Only a.js (ineligible) is walked; b.js might hold eligible
  // functions, so the S6 claim cannot be made about the repo.
  const scan = await scanTree(files, {
    repo: "example/demo", sha: "abc123", maxFiles: 1, runner: FAST,
  });
  assert.equal(scan.files.notWalked, 1);
  assert.equal(scan.counts.eligible, 0);
  assert.equal(scan.state, "partial");
  assert.equal(scan.partial, true);
  assert.equal(scan.complete, false);
  assert.equal(scan.reconciliation.ok, true);

  const noneWalked = await scanTree(files.slice(0, 1), {
    repo: "example/demo", sha: "abc123", maxFiles: 0, runner: FAST,
  });
  assert.equal(noneWalked.files.notWalked, 1);
  assert.equal(noneWalked.state, "partial");
  assert.equal(noneWalked.complete, false);
});

test("re-running a scan at the same SHA reproduces the same result (S3e)", async () => {
  const first = await scanTree(MATH_TREE, { repo: "example/demo", sha: "abc123", runner: FAST });
  const second = await scanTree(MATH_TREE, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.deepEqual(second, first);
});

test("the reconciliation check itself fails on counts that do not add up (S5)", () => {
  assert.equal(checkScanReconciliation(
    { discovered: 3, eligible: 2, ineligible: 1, scanned: 2, notScanned: 0 }).ok, true);
  assert.equal(checkScanReconciliation(
    { discovered: 3, eligible: 2, ineligible: 0, scanned: 2, notScanned: 0 }).ok, false);
  assert.equal(checkScanReconciliation(
    { discovered: 3, eligible: 2, ineligible: 1, scanned: 1, notScanned: 0 }).ok, false);
});

test("the default bounds are the §4 numbers", () => {
  assert.equal(SCAN_LIMITS.maxFiles, 1000);
  assert.equal(SCAN_LIMITS.maxFunctions, 200);
  assert.equal(SCAN_LIMITS.timeLimitMs, 10 * 60 * 1000);
});

test("execution context: ES module imports are followed to sibling modules", async () => {
  const files = [
    { path: "src/helper.js", source:
      "export function double(n) { return n * 2; }\nexport const FACTOR = 3;\n" },
    { path: "src/main.js", source:
      "import { double, FACTOR } from \"./helper.js\";\n" +
      "export function scaled(n) { return double(n) * FACTOR; }\n" },
  ];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.equal(scan.state, "complete");
  const scaled = scan.scanned.find((f) => f.name === "scaled");
  assert.ok(scaled);
  assert.deepEqual(scaled.support.included, [
    "FACTOR (src/helper.js)", "double (src/helper.js)",
  ]);
  assert.deepEqual(scaled.support.unresolved, []);
  assert.ok(scaled.rows.some((r) => r.status === "held"));
  assert.ok(!scaled.rows.some((r) => /is not defined/.test(r.output)));
});

test("execution context: multi-line and hex literal bindings are included whole", async () => {
  const files = [{ path: "src/a.js", source: `
const NOTE =
  "alpha " +
  "beta";
const SIG = 0x06054b50;
export function describe(x) { return NOTE + ":" + SIG + ":" + x; }
` }];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  const describe = scan.scanned.find((f) => f.name === "describe");
  assert.ok(describe);
  assert.deepEqual(describe.support.included, ["NOTE (src/a.js)", "SIG (src/a.js)"]);
  // The multi-line string survived assembly whole, and the hex
  // constant kept its value: no row is a parse failure.
  assert.ok(describe.rows.some((r) => r.output.includes("alpha beta:101010256")));
  assert.ok(!describe.rows.some((r) => /SyntaxError/.test(r.output)));
});

test("a module whose own names match the runner's names still scans", async () => {
  // The runner program keeps its working names (TAG, setOwn and
  // friends) inside its own scope; a scanned module declaring the
  // same names at top level must not break the runner for its rows.
  const files = [{ path: "src/ser.js", source: `
const TAG = "typ";
export function encodeIt(v) { return TAG + ":" + v; }
` }];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  const encodeIt = scan.scanned.find((f) => f.name === "encodeIt");
  assert.ok(encodeIt);
  assert.ok(encodeIt.rows.some((r) => r.status === "held"));
  assert.ok(!encodeIt.rows.some((r) => /already been declared/.test(r.output)));
});

test("a caller whose helper could not be included is not scanned, not reported broken", async () => {
  const files = [{ path: "src/disc.js", source: `
function helper(n) { const fs = require("fs"); return fs ? n : n; }
export function caller(n) { return helper(n) + 1; }
` }];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.equal(scan.scanned.find((f) => f.name === "caller"), undefined);
  const entry = scan.notScanned.find((f) => f.name === "caller");
  assert.ok(entry);
  assert.equal(entry.reason, NOT_SCANNED.error);
  assert.match(entry.detail, /helper/);
  assert.equal(scan.reconciliation.ok, true);
});

test("a function using a global the sandbox strips is not scanned", async () => {
  const files = [{ path: "src/b.js", source:
    "export function isBuf(x) { return Buffer.isBuffer(x); }\n" }];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.equal(scan.counts.scanned, 0);
  assert.equal(scan.notScanned.length, 1);
  assert.equal(scan.notScanned[0].reason, NOT_SCANNED.error);
  assert.match(scan.notScanned[0].detail, /Buffer/);
});

test("a function that throws its own validation error on every input is not scanned", async () => {
  const files = [{ path: "src/v.js", source: `
export function mustBeRecord(r) {
  if (!r || r.kind !== "runner-result") throw new TypeError("result must be a runner result");
  return r.value;
}
` }];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.equal(scan.counts.scanned, 0);
  assert.equal(scan.notScanned.length, 1);
  assert.equal(scan.notScanned[0].reason, NOT_SCANNED.error);
  // No valid baseline exists for this function (its one parameter
  // must be a record of a shape the battery cannot construct), so
  // the baseline soundness check is what routes it.
  assert.match(scan.notScanned[0].detail, /could not construct a valid baseline call/);
});

test("a function whose baseline call throws on a misshapen baseline is not scanned", async () => {
  // The battery cannot construct a callback: keyFor's baseline is a
  // plain value, so every case that reaches the call dies on the
  // battery's construction, not on the function's logic.
  const files = [{ path: "src/m.js", source: `
export function countBy(items, keyFor) {
  const out = {};
  for (const item of items) { const k = keyFor(item); out[k] = (out[k] ?? 0) + 1; }
  return out;
}
` }];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.equal(scan.counts.scanned, 0);
  assert.equal(scan.notScanned.length, 1);
  assert.equal(scan.notScanned[0].reason, NOT_SCANNED.error);
  assert.match(scan.notScanned[0].detail, /could not construct a valid baseline call/);
  assert.equal(scan.reconciliation.ok, true);
});

test("a function whose baseline returns but whose every battery case throws is not scanned, and the detail claims only what the cases show", async () => {
  // The baseline record is just well-formed enough for countLine
  // to return a value (the baseline probe passes), but every
  // variation the battery builds breaks the record's shape, so
  // every case throws and the post-run backstop routes it. The
  // detail must not claim nothing ever returned: the baseline
  // call the scan itself ran did return.
  const files = [{ path: "src/w.js", source: `
export function countLine(scan) {
  const { scanned, ineligible, notScanned } = scan.counts;
  return scanned + " tested, " + ineligible + " skipped, " + notScanned + " not yet tested";
}
` }];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  assert.equal(scan.counts.scanned, 0);
  assert.equal(scan.notScanned.length, 1);
  assert.equal(scan.notScanned[0].reason, NOT_SCANNED.error);
  assert.match(scan.notScanned[0].detail, /every case in the battery threw/);
  assert.doesNotMatch(scan.notScanned[0].detail, /none returned/);
  assert.equal(scan.reconciliation.ok, true);
});

test("a function that throws on one targeted input and returns otherwise still scans and breaks", async () => {
  const files = [{ path: "src/d.js", source: `
export function divide(a, b) { if (b === 0) throw new Error("no zero"); return a / b; }
` }];
  const scan = await scanTree(files, { repo: "example/demo", sha: "abc123", runner: FAST });
  const divide = scan.scanned.find((f) => f.name === "divide");
  assert.ok(divide);
  assert.ok(divide.rows.some((r) => r.status === "held"));
  assert.ok(divide.rows.some((r) => r.status === "broke"));
  assert.ok(divide.summary.assumptionsHeld > 0);
  assert.ok(divide.summary.assumptionsHeld < divide.summary.assumptionsTested);
});

// The §4.4 corpus acceptance test: an end-to-end scan of the card
// 45 corpus completes with reconciled accounting and per-function
// held/broke results. The corpus lives outside this repo, so the
// test skips when it is not on disk.
const corpusRoot = process.env.BLINDMERGE_CORPUS_DIR ??
  join(homedir(), "workspace", "blindmerge", "scan-corpus");
const corpusPresent = existsSync(join(corpusRoot, "v1", "manifest.json")) &&
  existsSync(join(corpusRoot, "v2", "manifest.json"));

test("end-to-end scan of the scan corpus reconciles, with per-function results",
  { skip: !corpusPresent }, async () => {
    const files = [];
    for (const version of ["v1", "v2"]) {
      const versionRoot = join(corpusRoot, version);
      const manifest = JSON.parse(readFileSync(join(versionRoot, "manifest.json"), "utf8"));
      const listed = new Set();
      for (const pkg of manifest.packages) {
        for (const file of pkg.files ?? []) listed.add(`${pkg.name}/${file}`);
      }
      for (const file of readLocalTree(versionRoot)) {
        if (listed.has(file.path)) files.push({ path: `${version}/${file.path}`, source: file.source });
      }
    }
    const scan = await scanTree(files, {
      repo: "BlindMerge scan corpus (local fixture)",
      batteryCap: 6, runner: FAST,
    });
    // Ground truth (corpus README): 99 listed functions — 80
    // eligible (78 exported + 2 internal), 19 ineligible.
    assert.equal(scan.counts.discovered, 99);
    assert.equal(scan.counts.eligible, 80);
    assert.equal(scan.counts.ineligible, 19);
    assert.equal(scan.reconciliation.ok, true);
    assert.equal(scan.counts.scanned + scan.counts.notScanned, 80);
    assert.ok(scan.counts.scanned > 0);
    for (const fn of scan.scanned) {
      assert.ok(fn.rows.length > 0, `${fn.name} has rows`);
      assert.equal(fn.summary.inputs, fn.rows.length);
    }
    // Cross-file and frozen-table support reach the real corpus:
    // legacyDiscount runs through round2 from its sibling module.
    const discount = scan.scanned.find((f) => f.name === "legacyDiscount");
    assert.ok(discount);
    assert.ok(discount.rows.some((r) => r.status === "held"));
    const scored = scan.scanned.find((f) => f.name === "scoreWithDefaults");
    assert.ok(scored);
    assert.ok(scored.rows.some((r) => r.status === "held"));
  });
