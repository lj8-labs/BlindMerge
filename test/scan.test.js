// Scan orchestration tests (card 50). Run with: npm test
//
// Covers the §4 acceptance behaviour: a function counts as scanned
// only when the full engine ran on it (S1); bounds label a scan
// partial and list what was left out (S2/S3); the full accounting
// reconciles exactly or the scan is failed (S4/S5); a repo with no
// eligible functions produces the S6 state; re-running at the same
// SHA reproduces the same result (S3e); and every result carries
// its repo and SHA label (S8). The card 45 corpus end-to-end test
// runs when the workspace corpus is present on disk and skips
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

// The §4.4 corpus acceptance test: an end-to-end scan of the card
// 45 corpus completes with reconciled accounting and per-function
// held/broke results. The corpus lives outside this repo, so the
// test skips when it is not on disk.
const corpusRoot = process.env.BLINDMERGE_CORPUS_DIR ??
  join(homedir(), "workspace", "blindmerge", "scan-corpus");
const corpusPresent = existsSync(join(corpusRoot, "v1", "manifest.json")) &&
  existsSync(join(corpusRoot, "v2", "manifest.json"));

test("end-to-end scan of the card 45 corpus reconciles, with per-function results",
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
