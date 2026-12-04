// Launch-readiness metrics tests (card 63, C-B4). Run with: npm test
//
// Covers the counts-only contract: a real scan's metrics summary
// carries only numbers, fixed-vocabulary keys and timestamps (no
// function names, file paths, inputs or free-text reasons — an
// ineligible reason embedding a caller's identifier is bucketed,
// never copied); the C-B4 aggregates (started/completed, time to
// first completed scan, broke rate, skipped-by-reason, partial
// rate, guard copy stated as not observable); the metrics riding
// inside the held results record; the started count read at the
// dispatch source; and the readout tool over record files.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { scanTree } from "../src/scan/scan.js";
import {
  summariseScan, aggregateMetrics, skipBucketFor, notScannedBucketFor,
  METRICS_VERSION,
} from "../src/hosted/metrics.js";
import { resultsRecord, countScanStarts } from "../src/hosted/hosted.js";
import { DEMONSTRATION_REPO } from "../src/connect/connect.js";

const execFileAsync = promisify(execFile);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHA = "0123456789abcdef0123456789abcdef01234567";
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

function syntheticScan(overrides = {}) {
  return {
    repo: DEMONSTRATION_REPO, sha: SHA, state: "complete", partial: false,
    totals: { inputs: 10, assumptionsTested: 4, assumptionsHeld: 3, assumptionsBroke: 1 },
    counts: { discovered: 3, eligible: 2, ineligible: 1, scanned: 2, notScanned: 0 },
    scanned: [
      { name: "f", file: "src/f.js", line: 1, rows: [
        { status: "broke", guard: "if (!x) return 0;" },
        { status: "held" },
      ] },
    ],
    ineligible: [{ name: "g", file: "src/g.js", line: 1, reason: "Mutates its input argument (secretName)" }],
    notScanned: [],
    files: { skippedByCategory: { "not JavaScript": 2 } },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Buckets: fixed vocabulary, identifiers never survive
// ---------------------------------------------------------------------------

test("skip reasons bucket into the fixed vocabulary", () => {
  assert.equal(skipBucketFor("Uses Date.now() (wall clock)"), "nondeterministic");
  assert.equal(skipBucketFor("DOM access via document"), "dom");
  assert.equal(skipBucketFor("Network access via fetch"), "io");
  assert.equal(skipBucketFor("Mutates its input argument (items)"), "state");
  assert.equal(skipBucketFor("can't test this yet — unsupported construct"), "unsupported");
});

// ---------------------------------------------------------------------------
// Per-scan summary from a real scan
// ---------------------------------------------------------------------------

test("a real scan's summary is counts only — no names, paths or reasons leak", async () => {
  const scan = await scanTree(MATH_TREE, { repo: "example/demo", sha: "abc123", runner: FAST });
  const metrics = summariseScan(scan, { durationMs: 1234.6 });
  assert.equal(metrics.version, METRICS_VERSION);
  assert.equal(metrics.completed, true);
  assert.equal(metrics.partial, false);
  assert.equal(metrics.durationMs, 1235);
  assert.deepEqual(metrics.functions,
    { discovered: 3, eligible: 2, scanned: 2, ineligible: 1, notScanned: 0 });
  assert.deepEqual(metrics.ineligibleByReason, { nondeterministic: 1 });
  assert.deepEqual(metrics.filesSkippedByCategory, { "not JavaScript": 1 });
  assert.equal(metrics.guards.copied, null);
  assert.equal(metrics.guards.copyObservable, false);
  const text = JSON.stringify(metrics);
  assert.ok(!text.includes("stamp"), "function name leaked into metrics");
  assert.ok(!text.includes("math.js"), "file path leaked into metrics");
  assert.ok(!text.includes("wall clock"), "free-text reason leaked into metrics");
});

test("a partial scan is labelled partial and its not-scanned reasons are counted", async () => {
  const scan = await scanTree(MATH_TREE,
    { repo: "example/demo", sha: "abc123", runner: FAST, maxFunctions: 1 });
  assert.equal(scan.state, "partial");
  const metrics = summariseScan(scan);
  assert.equal(metrics.completed, true);
  assert.equal(metrics.partial, true);
  assert.equal(metrics.durationMs, null);
  assert.deepEqual(metrics.notScannedByReason, { "scan bound reached": 1 });
});

test("a not-scanned reason outside the frozen vocabulary is bucketed, not copied", () => {
  assert.equal(notScannedBucketFor("scan bound reached"), "scan bound reached");
  assert.equal(notScannedBucketFor("gave up on a free-text whim"), "other");
  const metrics = summariseScan(syntheticScan({
    counts: { discovered: 3, eligible: 2, ineligible: 1, scanned: 1, notScanned: 1 },
    notScanned: [
      { name: "h", file: "src/h.js", line: 1, reason: "gave up on secretName after 3 tries" },
    ],
  }));
  assert.deepEqual(metrics.notScannedByReason, { other: 1 });
  assert.ok(!JSON.stringify(metrics).includes("secretName"));
});

test("an ineligible reason embedding an identifier is bucketed, not copied", () => {
  const metrics = summariseScan(syntheticScan());
  assert.deepEqual(metrics.ineligibleByReason, { state: 1 });
  assert.ok(!JSON.stringify(metrics).includes("secretName"));
  assert.equal(metrics.guards.suggested, 1);
  assert.equal(metrics.guards.rowsBroke, 1);
  assert.equal(metrics.foundAssumptionThatDidNotHold, true);
});

// ---------------------------------------------------------------------------
// The held record carries the metrics (card 37 shape, extended)
// ---------------------------------------------------------------------------

test("results record carries metrics and derives duration from its stamps", () => {
  const record = resultsRecord(syntheticScan(), "2026-12-03T00:01:00.000Z",
    { startedAt: "2026-12-03T00:00:30.000Z" });
  assert.equal(record.startedAt, "2026-12-03T00:00:30.000Z");
  assert.equal(record.metrics.durationMs, 30000);
  assert.equal(record.metrics.completed, true);
  const bare = resultsRecord(syntheticScan(), "2026-12-03T00:01:00.000Z");
  assert.equal(bare.metrics.durationMs, null);
  assert.ok(!("startedAt" in bare));
});

// ---------------------------------------------------------------------------
// Started count: the dispatch source, or null — never a guess
// ---------------------------------------------------------------------------

test("started scans are counted from the scan workflow's runs", async () => {
  const fetchImpl = async (url) => {
    assert.ok(url.includes("/actions/workflows/blindmerge-scan.yml/runs"));
    return { ok: true, status: 200, json: async () => ({ total_count: 7 }) };
  };
  assert.equal(await countScanStarts({ token: "t", fetchImpl }), 7);
});

test("started count is null with no identity configured", async () => {
  // Since card 80 the hosted identity is the BlindMerge GitHub
  // App: with no app private key configured, no token can be
  // minted, no call is made, and the count is null — never a
  // guess, and never a fallback to a standing token.
  const previous = process.env.BLINDMERGE_APP_PRIVATE_KEY;
  delete process.env.BLINDMERGE_APP_PRIVATE_KEY;
  try {
    assert.equal(await countScanStarts({ fetchImpl: async () => { throw new Error("no call"); } }), null);
  } finally {
    if (previous !== undefined) process.env.BLINDMERGE_APP_PRIVATE_KEY = previous;
  }
});

// ---------------------------------------------------------------------------
// Aggregate readout: every C-B4 rate, with its denominator
// ---------------------------------------------------------------------------

function record(scan, completedAt, timing) {
  return resultsRecord(scan, completedAt, timing);
}

test("aggregate reports the C-B4 rates over held records", () => {
  const records = [
    record(syntheticScan(), "2026-12-03T00:01:00.000Z", { durationMs: 30000 }),
    record(syntheticScan({
      state: "partial", partial: true,
      totals: { inputs: 5, assumptionsTested: 2, assumptionsHeld: 2, assumptionsBroke: 0 },
    }), "2026-12-03T01:01:00.000Z", { durationMs: 10000 }),
    record(syntheticScan({ state: "failed", totals: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0, assumptionsBroke: 0 } }),
      "2026-12-03T02:01:00.000Z", { durationMs: 5000 }),
    { repo: DEMONSTRATION_REPO, sha: SHA, completedAt: "2026-12-02T00:00:00.000Z" }, // pre-instrumentation
  ];
  const agg = aggregateMetrics(records, { scansStarted: 5 });
  assert.equal(agg.scansStarted, 5);
  assert.equal(agg.scansCompleted, 2);
  assert.equal(agg.scansFailed, 1);
  assert.equal(agg.recordsWithoutMetrics, 1);
  assert.equal(agg.completionRate, 2 / 5);
  assert.equal(agg.partialScans, 1);
  assert.equal(agg.partialRate, 1 / 2);
  assert.equal(agg.scansFindingAssumptionThatDidNotHold, 1);
  assert.equal(agg.brokeRate, 1 / 2);
  assert.equal(agg.timeToFirstCompletedScanMs, 30000);
  assert.equal(agg.scanDurationMs.median, 20000);
  assert.equal(agg.scanDurationMs.p90, 30000);
  assert.equal(agg.scanDurationMs.measured, 2);
  assert.equal(agg.functionsDiscovered, 6);
  assert.equal(agg.functionsSkipped, 2);
  assert.equal(agg.skippedRate, 2 / 6);
  assert.equal(agg.skippedByReason.state.count, 2);
  assert.equal(agg.skippedByReason.state.rateOfDiscovered, 2 / 6);
  assert.equal(agg.guards.suggested, 2);
  assert.equal(agg.guards.copied, null);
  assert.equal(agg.guards.copyRate, null);
  assert.equal(agg.guards.copyObservable, false);
});

test("aggregate with no started count and no records reports nulls, not zeroes dressed as rates", () => {
  const agg = aggregateMetrics([]);
  assert.equal(agg.scansStarted, null);
  assert.equal(agg.scansCompleted, 0);
  assert.equal(agg.completionRate, null);
  assert.equal(agg.partialRate, null);
  assert.equal(agg.brokeRate, null);
  assert.equal(agg.timeToFirstCompletedScanMs, null);
});

// ---------------------------------------------------------------------------
// The readout tool over record files
// ---------------------------------------------------------------------------

test("metrics-report aggregates record files and prints counts only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "blindmerge-metrics-"));
  const a = join(dir, "a.json");
  const b = join(dir, "b.json");
  writeFileSync(a, JSON.stringify(record(syntheticScan(), "2026-12-03T00:01:00.000Z", { durationMs: 4000 })));
  writeFileSync(b, JSON.stringify(record(syntheticScan({ state: "partial", partial: true }),
    "2026-12-03T01:01:00.000Z", { durationMs: 6000 })));
  const { stdout } = await execFileAsync(process.execPath,
    [join(repoRoot, "tools", "metrics-report.js"), a, b]);
  const agg = JSON.parse(stdout);
  assert.equal(agg.scansStarted, null);
  assert.equal(agg.scansCompleted, 2);
  assert.equal(agg.partialRate, 1 / 2);
  assert.ok(!stdout.includes("secretName"));
  assert.ok(!stdout.includes("src/f.js"));
});
