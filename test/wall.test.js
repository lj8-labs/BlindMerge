// Proof-wall tests for repo scan results (card 52). Run with: npm test
//
// Covers the card 47 design draft's wall specification (§§5–6) and
// the acceptance criteria's wall requirements (§4 S4/S7, §1.4):
// the summary block and its four outcome states, per-function
// tiles carrying the breaking input and what happened, the
// skipped / not-yet-tested lists with the design's plain-language
// reasons, grouping and ordering, filters and search with live
// counts, the live (pending) tile state, and the language rule on
// everything the wall renders. One test renders a real scanTree
// result end to end, so the wall is checked against the shape the
// merged scan orchestration (card 50) actually produces.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  skipReasonFor, notScannedLine, wallEntries, filterCounts, buildGroups,
  renderScanTile, renderScanFunction, renderScanSummary, renderFilterChips,
  renderScanWall,
} from "../src/wall/scan-wall.js";
import * as copy from "../src/wall/copy.js";
import { scanTree } from "../src/scan/scan.js";

// Rendered HTML escapes apostrophes and quotes (render.js's
// escapeHtml); prose assertions read plainer with them restored.
function plain(html) {
  return html.replaceAll("&#39;", "'").replaceAll("&quot;", '"');
}

// ---------------------------------------------------------------------------
// Fixtures — scan-shaped objects, in the shape src/scan/scan.js returns.
// ---------------------------------------------------------------------------

function row(assumption, input, status, output) {
  return { caseId: assumption, assumption, input, status, outcome: status === "held" ? "returned" : "threw", output };
}

function scannedFn({ name, file, line = 1, held = [], broke = [] }) {
  const rows = [
    ...held.map(([a, i, o]) => row(a, i, "held", o)),
    ...broke.map(([a, i, o]) => row(a, i, "broke", o)),
  ];
  const summary = {
    inputs: rows.length,
    assumptionsTested: rows.length,
    assumptionsHeld: held.length,
    assumptionsBroke: broke.length,
  };
  return {
    name, file, line, exported: true,
    battery: { cap: 40, total: rows.length, generated: rows.length, truncated: false },
    assumptions: rows.map((r) => ({ id: r.caseId, assumption: r.assumption, held: r.status === "held" })),
    rows, summary,
    summaryLine: "tested against N inputs",
    support: { included: [], unresolved: [] },
  };
}

// The design draft's worked example (§9): the demo calculateTotal
// at repo scale — 15 inputs, 12 assumptions held, 3 that did not
// hold (null items, negative quantity, discount over 100%).
function workedExampleScan() {
  const held = Array.from({ length: 12 }, (_, i) => [
    `Assumption ${i + 1}`, `calculateTotal([], ${i})`, "0",
  ]);
  const fn = scannedFn({
    name: "calculateTotal", file: "src/checkout.js", line: 14,
    held,
    broke: [
      ["Assumes items is always a list, never null", "calculateTotal(null, 10)", "threw TypeError: items is not iterable"],
      ["Assumes quantities are never negative", "calculateTotal([{price:25,quantity:-2}], 0)", "-50"],
      ["Assumes the discount never exceeds the full price", "calculateTotal([{price:80,quantity:1}], 150)", "-40"],
    ],
  });
  return {
    repo: "example/shop", sha: "abc123", label: "example/shop @ abc123",
    state: "complete", complete: true, partial: false, partialReasons: [],
    files: { walked: 3, scanned: 1, skipped: [], skippedByCategory: {}, notWalked: 0 },
    counts: { discovered: 1, eligible: 1, ineligible: 0, scanned: 1, notScanned: 0, anonymousCallbacks: 0 },
    totals: { inputs: 15, assumptionsTested: 15, assumptionsHeld: 12, assumptionsBroke: 3 },
    summaryLine: "tested against 15 inputs, 12 of 15 assumptions held, 3 broke.",
    scanned: [fn], ineligible: [], notScanned: [],
    reconciliation: { discoveredOk: true, eligibleOk: true, ok: true },
  };
}

function mixedScan() {
  const brokeFn = scannedFn({
    name: "applyDiscount", file: "src/zzz.js", line: 3,
    held: [["Assumes a 0% discount changes nothing", "applyDiscount(50, 0)", "50"]],
    broke: [["Assumes the discount never exceeds 100%", "applyDiscount(80, 150)", "-40"]],
  });
  const heldFn = scannedFn({
    name: "addDays", file: "src/aaa.js", line: 5,
    held: [["Assumes a zero count returns the day", "addDays(4, 0)", "4"]],
    broke: [],
  });
  return {
    repo: "example/shop", sha: "def456", label: "example/shop @ def456",
    state: "complete", complete: true, partial: false, partialReasons: [],
    files: {
      walked: 4, scanned: 2,
      skipped: [{ path: "notes.md", category: "not JavaScript" }],
      skippedByCategory: { "not JavaScript": 1 }, notWalked: 0,
    },
    counts: { discovered: 4, eligible: 2, ineligible: 1, scanned: 2, notScanned: 1, anonymousCallbacks: 0 },
    totals: { inputs: 3, assumptionsTested: 3, assumptionsHeld: 2, assumptionsBroke: 1 },
    summaryLine: "tested against 3 inputs, 2 of 3 assumptions held, 1 broke.",
    scanned: [heldFn, brokeFn],
    ineligible: [{ name: "fetchPrice", file: "src/api.js", line: 2, reason: "Network access via fetch" }],
    notScanned: [{ name: "slowTotal", file: "src/zzz.js", line: 40, reason: "scan bound reached" }],
    reconciliation: { discoveredOk: true, eligibleOk: true, ok: true },
  };
}

// ---------------------------------------------------------------------------
// The summary block and its states
// ---------------------------------------------------------------------------

test("worked example (§9): summary sentence, lead line and function row match the design", () => {
  const html = plain(renderScanWall(workedExampleScan()));
  assert.ok(html.includes(
    "Prove It — tested against 15 inputs across 1 function, 12 of 15 assumptions held, 3 broke."));
  assert.ok(html.includes(
    "3 assumptions didn't hold, in 1 function. Each red tile shows the exact input that broke it and what the function did."));
  assert.ok(html.includes("calculateTotal"));
  assert.ok(html.includes(
    "— tested against 15 inputs, 12 assumptions held · 3 didn't hold"));
  assert.ok(html.includes("1 function tested · 0 skipped · 0 not yet tested"));
  assert.ok(html.includes(copy.DISCLAIMER));
  assert.ok(html.includes("example/shop @ abc123"));
});

test("a red tile carries its breaking input, what happened, and the Didn't hold pill", () => {
  const html = plain(renderScanWall(workedExampleScan()));
  assert.ok(html.includes("calculateTotal(null, 10)"));
  assert.ok(html.includes("threw TypeError: items is not iterable"));
  assert.ok(html.includes("Didn't hold"));
  assert.ok(html.includes("Held"));
  // Functions with a broke tile start expanded.
  assert.ok(html.includes('<details class="function broke" data-status="broke" open>'));
});

test("everything held: the mandatory follow-on line renders and held functions start collapsed", () => {
  const scan = workedExampleScan();
  scan.scanned = [scannedFn({
    name: "addDays", file: "src/dates.js", line: 2,
    held: [["Assumes a zero count returns the day", "addDays(4, 0)", "4"]], broke: [],
  })];
  scan.counts = { ...scan.counts, scanned: 1 };
  scan.totals = { inputs: 1, assumptionsTested: 1, assumptionsHeld: 1, assumptionsBroke: 0 };
  const html = plain(renderScanWall(scan));
  assert.ok(html.includes("Every assumption in this run held."));
  assert.ok(html.includes(
    "That means these functions survived this battery. It doesn't mean they handle every possible input — only the 1 that were run."));
  // The §5.4 follow-on must not invite adding your own inputs until
  // the §6.7 per-function actions exist (PR #9 nitpick round).
  assert.ok(!html.includes("Add your own inputs"));
  assert.ok(!html.includes('data-status="held" open'));
});

test("partial scan: banner, D-of-T sentence, explanation and not-yet-tested rows", () => {
  const scan = workedExampleScan();
  scan.state = "partial"; scan.complete = false; scan.partial = true;
  scan.partialReasons = ["scan bound reached"];
  scan.counts = { ...scan.counts, eligible: 3, scanned: 1, notScanned: 2 };
  scan.notScanned = [
    { name: "laterOne", file: "src/checkout.js", line: 60, reason: "scan bound reached" },
    { name: "laterTwo", file: "src/checkout.js", line: 80, reason: "scan time limit reached" },
  ];
  scan.totals = { inputs: 15, assumptionsTested: 15, assumptionsHeld: 15, assumptionsBroke: 0 };
  scan.scanned[0] = scannedFn({
    name: "calculateTotal", file: "src/checkout.js", line: 14,
    held: [["Assumes the list can be empty", "calculateTotal([], 10)", "0"]], broke: [],
  });
  const html = renderScanWall(scan);
  assert.ok(html.includes("Partial scan"));
  assert.ok(html.includes("tested against 15 inputs across 1 of 3 functions, 15 assumptions held."));
  assert.ok(html.includes(
    "Only the 1 tested function has results. The other 2 are listed as not yet tested — this scan says nothing about them."));
  assert.ok(html.includes("laterOne"));
  assert.ok(html.includes("Not yet tested in this scan."));
  assert.ok(html.includes("1 function tested · 0 skipped · 2 not yet tested"));
});

test("no testable functions: the S6 state, with the skipped list shown in full", () => {
  const scan = {
    repo: "example/empty", sha: "000", label: "example/empty @ 000",
    state: "no testable functions found", complete: true, partial: false, partialReasons: [],
    files: { walked: 4, scanned: 2, skipped: [], skippedByCategory: {}, notWalked: 0 },
    counts: { discovered: 2, eligible: 0, ineligible: 2, scanned: 0, notScanned: 0, anonymousCallbacks: 0 },
    totals: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0, assumptionsBroke: 0 },
    summaryLine: null,
    scanned: [],
    ineligible: [
      { name: "fetchPrice", file: "src/api.js", line: 2, reason: "Network access via fetch" },
      { name: "renderCard", file: "src/ui.js", line: 9, reason: "DOM access via document" },
    ],
    notScanned: [],
    reconciliation: { discoveredOk: true, eligibleOk: true, ok: true },
  };
  // Even a narrowing filter must not hide the list — it is the result (§5.3).
  const html = renderScanWall(scan, { filter: "held" });
  assert.ok(html.includes("No testable functions found in example/empty"));
  assert.ok(html.includes("The scan walked 4 files and found 2 functions, all skipped."));
  assert.ok(html.includes("fetchPrice"));
  assert.ok(html.includes("renderCard"));
  assert.ok(html.includes(copy.SKIP_REASONS.io));
  assert.ok(html.includes(copy.SKIP_REASONS.dom));
  // Never the summary phrasing at N = 0.
  assert.ok(!html.includes("tested against 0 inputs"));
});

test("a scan whose counts do not reconcile renders as failed, with no wall", () => {
  const scan = workedExampleScan();
  scan.state = "failed"; scan.complete = false;
  scan.failure = "The scan counts do not reconcile: discovered 9 against eligible 1 + ineligible 0.";
  const html = renderScanWall(scan);
  assert.ok(html.includes("The scan counts do not reconcile"));
  assert.ok(!html.includes("file-group"));
  assert.ok(!html.includes("calculateTotal"));
});

// ---------------------------------------------------------------------------
// Skip reasons and not-scanned lines
// ---------------------------------------------------------------------------

test("engine skip reasons map onto the design's six strings (§6.5)", () => {
  const cases = [
    ["Network access via fetch", copy.SKIP_REASONS.io],
    ["Filesystem access via require('fs')", copy.SKIP_REASONS.io],
    ["Reads from browser localStorage (external state / I/O)", copy.SKIP_REASONS.io],
    ["Writes to browser localStorage (external state / I/O)", copy.SKIP_REASONS.io],
    ["DOM access via document", copy.SKIP_REASONS.dom],
    ["Uses Math.random() (randomness)", copy.SKIP_REASONS.nondeterministic],
    ["Uses Date.now() (wall clock)", copy.SKIP_REASONS.nondeterministic],
    ["Reads the wall clock via new Date() with no input", copy.SKIP_REASONS.nondeterministic],
    ["Mutates its input argument (items)", copy.SKIP_REASONS.state],
    ["Mutates module-level state (cache)", copy.SKIP_REASONS.state],
    ["Reads and mutates module-level state (cache)", copy.SKIP_REASONS.state],
    ["Reads module-level state (table) that can change between calls", copy.SKIP_REASONS.state],
    ["Mutates the object it is called on (this), which is not one of its arguments", copy.SKIP_REASONS.state],
    ["can't test this yet — unsupported construct", copy.SKIP_REASONS.unsupported],
    ["some reason nobody has seen before", copy.SKIP_REASONS.unsupported],
  ];
  for (const [engine, expected] of cases) {
    assert.equal(skipReasonFor(engine), expected, engine);
  }
});

test("not-scanned lines: bounds read as not yet tested, attempts that failed read as couldn't be tested", () => {
  assert.equal(notScannedLine({ reason: "scan bound reached" }), copy.NOT_YET_TESTED);
  assert.equal(notScannedLine({ reason: "scan time limit reached" }), copy.NOT_YET_TESTED);
  assert.equal(notScannedLine({ reason: "timed out in sandbox" }), copy.COULDNT_BE_TESTED_TIMED_OUT);
  assert.equal(notScannedLine({ reason: "extraction/execution error" }), copy.COULDNT_BE_TESTED_ERRORED);
});

// ---------------------------------------------------------------------------
// Grouping, ordering, filters, search
// ---------------------------------------------------------------------------

test("grouping: files with a broke function come first; file order restores path order (§6.2/§6.3)", () => {
  const scan = mixedScan();
  const failuresFirst = buildGroups(wallEntries(scan), "failures").map((g) => g.file);
  assert.deepEqual(failuresFirst, ["src/zzz.js", "src/aaa.js", "src/api.js"]);
  const fileOrder = buildGroups(wallEntries(scan), "file").map((g) => g.file);
  assert.deepEqual(fileOrder, ["src/aaa.js", "src/api.js", "src/zzz.js"]);
  // Within a file, source order by line: the scanned function (line 3)
  // precedes the not-yet-tested one (line 40).
  const zzz = buildGroups(wallEntries(scan), "file").find((g) => g.file === "src/zzz.js");
  assert.deepEqual(zzz.entries.map((e) => e.fn.name), ["applyDiscount", "slowTotal"]);
});

test("filter counts are functions, and chips carry them (§6.6)", () => {
  const scan = mixedScan();
  assert.deepEqual(filterCounts(scan), { all: 4, broke: 1, held: 1, skipped: 1, "not-tested": 1 });
  const chips = plain(renderFilterChips(scan, "all"));
  assert.ok(chips.includes('data-filter="broke"'));
  assert.ok(chips.includes("Didn't hold"));
});

test("filters narrow the wall and the showing line keeps the summary honest (§6.8)", () => {
  const scan = mixedScan();
  const heldOnly = renderScanWall(scan, { filter: "held" });
  assert.ok(heldOnly.includes("addDays"));
  assert.ok(!heldOnly.includes("applyDiscount"));
  assert.ok(heldOnly.includes("Showing 1 of 4 functions. The summary above covers the whole scan."));
  // The summary block itself still reports the whole scan.
  assert.ok(heldOnly.includes("2 functions tested · 1 skipped · 1 not yet tested"));
  const skippedOnly = renderScanWall(scan, { filter: "skipped" });
  assert.ok(skippedOnly.includes("fetchPrice"));
  assert.ok(skippedOnly.includes(copy.SKIP_REASONS.io));
});

test("search matches names and file paths, and an empty result says so (§6.6)", () => {
  const scan = mixedScan();
  const byPath = renderScanWall(scan, { query: "api.js" });
  assert.ok(byPath.includes("fetchPrice"));
  assert.ok(!byPath.includes("addDays"));
  const none = plain(renderScanWall(scan, { query: "zzz-no-match" }));
  assert.ok(none.includes('No functions match "zzz-no-match" in this scan.'));
});

// ---------------------------------------------------------------------------
// Tiles: pending state, guards, escaping
// ---------------------------------------------------------------------------

test("pending tiles are neutral shells for the live flip (§4.1)", () => {
  const tile = renderScanTile(
    { assumption: "Assumes the list can be empty", input: "f([])", status: "held", output: "0" },
    { pending: true },
  );
  assert.ok(tile.includes("Not run yet"));
  assert.ok(!tile.includes("Held"));
});

test("a tile carrying a guard shows it, with the follow-up line; the next-step line joins the summary", () => {
  const scan = workedExampleScan();
  scan.scanned[0].rows = scan.scanned[0].rows.map((r) =>
    r.status === "broke" && r.input.includes("null")
      ? { ...r, guard: "if (!Array.isArray(items)) return 0;", why: "A caller passing no list gets a crash today." }
      : r);
  const html = renderScanWall(scan);
  assert.ok(html.includes("Suggested guard:"));
  assert.ok(html.includes("if (!Array.isArray(items)) return 0;"));
  assert.ok(html.includes("Add it yourself, then scan again"));
  assert.ok(html.includes("A caller passing no list gets a crash today."));
  assert.ok(html.includes(copy.NEXT_STEP_WITH_GUARDS));
  // Without any guard in the data, the next-step line stays out.
  assert.ok(!renderScanWall(workedExampleScan()).includes(copy.NEXT_STEP_WITH_GUARDS));
});

test("names, assumptions and outputs are escaped", () => {
  const fn = scannedFn({
    name: "evil<Name>", file: "src/x.js", line: 1,
    held: [["Assumes <b>bold</b> input", "evil<Name>(\"<script>\")", "<img>"]], broke: [],
  });
  const html = renderScanFunction(fn);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("evil&lt;Name&gt;"));
  assert.ok(html.includes("&lt;img&gt;"));
});

test("the live announcement line is per function (§6.8)", () => {
  const fn = workedExampleScan().scanned[0];
  assert.equal(copy.functionFinishedLine(fn), "calculateTotal finished: 12 assumptions held, 3 didn't hold");
});

// ---------------------------------------------------------------------------
// The language rule on everything the wall renders (§1.4)
// ---------------------------------------------------------------------------

test("no rendered wall upgrades a count into a claim", () => {
  const banned = ["prov" + "en", "corr" + "ect", "verif" + "ied", "bug" + "-free", "guarante" + "ed", "100%"];
  const renders = [
    renderScanWall(workedExampleScan()),
    renderScanWall(mixedScan()),
    renderScanWall(mixedScan(), { filter: "broke" }),
    renderScanSummary(workedExampleScan()),
  ];
  for (const html of renders) {
    for (const word of banned) {
      assert.ok(!new RegExp(`\\b${word}\\b`, "i").test(html), `wall contains banned wording: ${word}`);
    }
  }
});

// ---------------------------------------------------------------------------
// End to end against the real scan shape (card 50)
// ---------------------------------------------------------------------------

test("a real scanTree result renders with its label, totals and skipped reasons", async () => {
  const tree = [
    { path: "src/math.js", source: `
function add(a, b) { return a + b; }
function stamp() { return Date.now(); }
module.exports = { add, stamp };
` },
    { path: "notes.md", source: "# notes\n" },
  ];
  const scan = await scanTree(tree, { repo: "example/demo", sha: "abc123", runner: { timeoutMs: 400 } });
  assert.equal(scan.state, "complete");
  const html = renderScanWall(scan);
  assert.ok(html.includes("example/demo @ abc123"));
  assert.ok(html.includes(`tested against ${scan.totals.inputs} inputs across 1 function`));
  assert.ok(html.includes("add"));
  // stamp is listed as skipped, with the design's plain-language reason.
  assert.ok(html.includes("stamp"));
  assert.ok(html.includes(copy.SKIP_REASONS.nondeterministic));
  assert.ok(html.includes(
    `${scan.counts.scanned} function tested · ${scan.counts.ineligible} skipped · ${scan.counts.notScanned} not yet tested`));
  assert.ok(html.includes("not JavaScript: 1"));
});
