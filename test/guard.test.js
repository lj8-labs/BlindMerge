// Guard suggester tests. Run with: npm test
//
// Every behaviour in card 36's done criteria has a test here: every
// broke row offers at most one one-line guard stating the assumption
// it guards, suggestions are deterministic and rule-based (the whole
// extractor class list is covered by a builder or a stated no-guard
// reason), nothing is written into the user's code, re-running uses
// the identical battery, and a row flips to held only when the
// re-run shows the guard working.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  suggestForResult,
  suggestGuards,
  buildGuardedSource,
  verifyGuards,
  runWithGuards,
  guardLine,
  coveredGuardClasses,
  noGuardClasses,
  noGuardReason,
} from "../src/guard/suggest.js";
import { extractAssumptions } from "../src/extractor/extract.js";
import { generateBattery } from "../src/battery/generate.js";
import { runCases } from "../src/runner/sandbox.js";
import { argsToJson } from "../src/runner/serialize.js";

const GET_INITIALS = `/** Returns a person's initials from their name. */
   function getInitials(fullName) { const parts = fullName.trim().split(" "); return (parts[0][0] + parts[1][0]).toUpperCase(); }`;
const READ_POSTCODE = `/** Returns the postcode from a user record, or undefined when the user has no address on file. */
   function readPostcode(user) { return user.address.postcode; }`;
const AVERAGE = `/** Returns the average of a list of numbers. Returns 0 for an empty list. */
   function average(numbers) { const total = numbers.reduce((sum, n) => sum + n, 0); return total / numbers.length; }`;
const FORMAT_DATE = `/** Formats a Date as "YYYY-MM-DD". */
   function formatDate(date) { const year = date.getFullYear(); const month = date.getMonth(); const day = date.getDate(); const mm = String(month).padStart(2, "0"); const dd = String(day).padStart(2, "0"); return \`\${year}-\${mm}-\${dd}\`; }`;
const SHOUT = "const shout = (word) => word.toUpperCase();";
const MEDIAN = `/** Returns the median of a list of numbers. */
   function median(numbers) { const mid = Math.floor(numbers.length / 2); return numbers[mid]; }`;
const CLAMP = `/** Clamps a value into the range 0 to 100. */
   function clampPercent(value) { return Math.min(value, 100); }`;

function entryFor(source, inputClass) {
  return extractAssumptions(source).assumptions.find((a) => a.inputClass === inputClass);
}

test("every input class the extractor can emit has a guard builder or a stated no-guard reason", () => {
  const text = readFileSync(new URL("../src/extractor/extract.js", import.meta.url), "utf8");
  const literals = [...new Set(
    [...text.matchAll(/inputClass:\s*"([^"]+)"/g)].map((m) => m[1]),
  )].sort();
  assert.ok(literals.length >= 60);
  const covered = coveredGuardClasses();
  const noGuard = noGuardClasses();
  for (const inputClass of [...literals, "zero-divisor", "zero-total"]) {
    assert.ok(
      covered.includes(inputClass) || noGuard.includes(inputClass),
      `no guard builder or no-guard reason for ${inputClass}`,
    );
    if (noGuard.includes(inputClass)) {
      assert.ok(!covered.includes(inputClass), `${inputClass} is in both lists`);
      assert.ok(noGuardReason(inputClass).length > 0);
    }
  }
});

test("a broke targeted row offers exactly one one-line guard stating its assumption", async () => {
  const outcome = await suggestGuards(GET_INITIALS);
  const { counts } = outcome;
  const entry = entryFor(GET_INITIALS, "missing-second-part");
  const mine = outcome.suggestions.filter((s) => s.assumptionId === entry.id);
  assert.equal(mine.length, 1);
  assert.equal(
    mine[0].guard,
    'if (typeof fullName !== "string" || fullName.trim().split(" ").length < 2) return undefined;',
  );
  assert.ok(!mine[0].guard.includes("\n"), "the guard is a single line");
  assert.equal(mine[0].assumption, entry.assumption);
  assert.equal(mine[0].inputClass, "missing-second-part");
  const line = guardLine(mine[0]);
  assert.ok(line.startsWith(mine[0].guard));
  assert.ok(line.includes(entry.assumption), "the display line states the assumption it guards");
  assert.equal(counts.suggested, outcome.suggestions.length);
});

test("the missing-link guard is built from the construct's own chain", async () => {
  const { suggestions } = await suggestGuards(READ_POSTCODE, {
    customInputs: [[{}]],
  });
  const entry = entryFor(READ_POSTCODE, "missing-address");
  const mine = suggestions.filter((s) => s.assumptionId === entry.id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].guard, "if (!user || !user.address) return undefined;");
});

test("the contract's stated fallback is the guard's fallback", async () => {
  const entry = entryFor(AVERAGE, "empty-array");
  const result = await runCases(AVERAGE, [
    { id: entry.id, assumption: entry.assumption, args: [[]], expected: 0 },
  ]);
  assert.equal(result.rows[0].status, "broke");
  const { suggestions } = suggestForResult(AVERAGE, result);
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].guard, "if (numbers.length === 0) return 0;");
});

test("the stated range bounds the clamp guards", async () => {
  const entry = entryFor(CLAMP, "negative-value");
  const result = await runCases(CLAMP, [
    { id: entry.id, assumption: entry.assumption, args: [-5], expected: 0 },
  ]);
  const { suggestions } = suggestForResult(CLAMP, result);
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].guard, "if (value < 0) return 0;");
  const verification = await verifyGuards(
    CLAMP, suggestions,
    [{ id: entry.id, assumption: entry.assumption, args: [-5], expected: 0 }],
    { result },
  );
  assert.equal(verification.verifications[0].flipped, true);
});

test("held assumptions get no suggestion, and a clean run gets none at all", async () => {
  const clean = await suggestGuards("function add(a, b) { return a + b; }");
  assert.equal(clean.counts.broke, 0);
  assert.deepEqual(clean.suggestions, []);
  // The average run's targeted rows break nothing in the runner
  // (its empty case returns NaN and lands held, as battery cases
  // carry no expected values), so no targeted suggestion is offered
  // for it — held assumptions are never given a guard.
  const average = await suggestGuards(AVERAGE);
  assert.deepEqual(
    average.suggestions.filter((s) => s.kind === "targeted"),
    [],
  );
});

test("at most one suggestion per assumption, however many rows tested it", async () => {
  const entry = entryFor(READ_POSTCODE, "missing-address");
  const cases = [
    { id: entry.id, assumption: entry.assumption, args: [{}] },
    { id: entry.id, assumption: entry.assumption, args: [{ address: undefined }] },
  ];
  const result = await runCases(READ_POSTCODE, cases);
  assert.deepEqual(result.rows.map((r) => r.status), ["broke", "broke"]);
  const { suggestions, counts } = suggestForResult(READ_POSTCODE, result);
  assert.equal(counts.broke, 1);
  assert.equal(suggestions.length, 1);
});

test("classes whose fix is a computation change are reported with no suggestion and a reason", async () => {
  const { suggestions, withoutSuggestion, counts } = await suggestGuards(FORMAT_DATE);
  assert.deepEqual(suggestions.filter((s) => s.kind === "targeted"), []);
  assert.equal(counts.withoutSuggestion, withoutSuggestion.length);
  const classes = withoutSuggestion.map((entry) => entry.inputClass).sort();
  assert.deepEqual(classes, ["year-not-padded", "zero-indexed-month"]);
  for (const entry of withoutSuggestion) {
    assert.match(entry.reason, /no guard offered/);
  }
});

test("a broke standard probe offers a guard built from the probe and the breaking value", async () => {
  const { battery, result, suggestions } = await runWithGuards(SHOUT);
  const standard = suggestions.suggestions.filter((s) => s.kind === "standard");
  assert.equal(standard.length, 1);
  assert.match(standard[0].assumptionId, /:standard:word:null$/);
  assert.equal(standard[0].guard, "if (word === null) return undefined;");
  assert.equal(result.rows.find((r) => r.caseId === standard[0].assumptionId).status, "broke");
  assert.ok(battery.total > 0);
});

test("a broke user-supplied input offers a guard from its shape", async () => {
  const { suggestions } = await suggestGuards(SHOUT, { customInputs: [[null]] });
  const custom = suggestions.filter((s) => s.kind === "custom");
  assert.equal(custom.length, 1);
  assert.equal(custom[0].guard, "if (word === null) return undefined;");
});

test("suggestions are deterministic: repeated runs are identical", async () => {
  const first = await suggestGuards(GET_INITIALS);
  for (let k = 0; k < 3; k += 1) {
    const next = await suggestGuards(GET_INITIALS);
    assert.equal(JSON.stringify(next.suggestions), JSON.stringify(first.suggestions));
    assert.equal(JSON.stringify(next.withoutSuggestion), JSON.stringify(first.withoutSuggestion));
  }
});

test("nothing is written into the user's code: the source is untouched and the module has no write path", async () => {
  const source = GET_INITIALS;
  const snapshot = source.slice();
  await runWithGuards(source);
  assert.equal(source, snapshot);
  const built = buildGuardedSource(source, (await suggestGuards(source)).suggestions);
  assert.ok(built.guardedSource !== source);
  assert.equal(source, snapshot);
  const moduleText = readFileSync(new URL("../src/guard/suggest.js", import.meta.url), "utf8");
  assert.ok(!moduleText.includes("node:fs"), "the suggester imports no filesystem API");
  assert.ok(!/writeFile|createWriteStream|appendFile/.test(moduleText));
});

test("re-running uses the identical battery, and the guarded copy stays testable", async () => {
  const run = await runWithGuards(GET_INITIALS);
  assert.equal(run.identicalCases, true);
  assert.equal(run.guardedResult.rejected, false);
  assert.equal(run.guardedResult.rows.length, run.battery.total);
  assert.equal(run.result.rows.length, run.battery.total);
  const signature = (battery) => JSON.stringify(
    battery.cases.map((c) => [c.id, argsToJson(c.args)]),
  );
  assert.equal(signature(generateBattery(GET_INITIALS)), signature(run.battery));
});

test("a row flips to held only when the re-run shows the guard working", async () => {
  const run = await runWithGuards(GET_INITIALS);
  const entry = entryFor(GET_INITIALS, "missing-second-part");
  const mine = run.verifications.find((v) => v.assumptionId === entry.id);
  assert.equal(mine.before, "broke");
  assert.equal(mine.after, "held");
  assert.equal(mine.flipped, true);
  // With every guard in place, the whole guarded run holds.
  assert.equal(
    run.guardedResult.summary.assumptionsHeld,
    run.guardedResult.summary.assumptionsTested,
  );
});

test("a guard that fires but does not fix the outcome does not flip the row", async () => {
  const entry = entryFor(MEDIAN, "unsorted-input");
  const cases = [
    { id: entry.id, assumption: entry.assumption, args: [[3, 1, 2]], expected: 2 },
  ];
  const result = await runCases(MEDIAN, cases);
  assert.equal(result.rows[0].status, "broke");
  const { suggestions } = suggestForResult(MEDIAN, result);
  assert.equal(suggestions.length, 1);
  // The guard intercepts the unsorted list and returns undefined;
  // the case expects the median, so the re-run still does not hold
  // and the verdict must stay broke — a guard is never taken on trust.
  const verification = await verifyGuards(MEDIAN, suggestions, cases, { result });
  assert.equal(verification.identicalCases, true);
  assert.equal(verification.verifications[0].before, "broke");
  assert.equal(verification.verifications[0].after, "broke");
  assert.equal(verification.verifications[0].flipped, false);
});

test("an expression-bodied function has nowhere to put a guard, and verification says so", async () => {
  const source = "const double = (n) => n * 2;";
  const built = buildGuardedSource(source, [
    { assumptionId: "x", assumption: "Assumes a number", guard: "if (n === null) return undefined;" },
  ]);
  assert.equal(built.guardedSource, null);
  assert.equal(built.applied.length, 0);
  assert.match(built.skipped[0].reason, /no block body/);
  const verification = await verifyGuards(
    source,
    [{ assumptionId: "x", assumption: "Assumes a number", guard: "if (n === null) return undefined;" }],
    [{ id: "x", assumption: "Assumes a number", args: [null] }],
  );
  assert.equal(verification.verifications[0].flipped, false);
});

test("the guarded copy inserts every guard at the top of the body, in order", async () => {
  const { suggestions } = await suggestGuards(READ_POSTCODE, { customInputs: [[{}]] });
  const built = buildGuardedSource(READ_POSTCODE, suggestions);
  assert.equal(built.applied.length, suggestions.length);
  const guardAt = built.guardedSource.indexOf(suggestions[0].guard);
  const bodyAt = built.guardedSource.indexOf("return user.address.postcode");
  assert.ok(guardAt !== -1 && guardAt < bodyAt);
});

test("turned-away functions get no suggestions", async () => {
  const out = await suggestGuards("function stamp() { return Date.now(); }");
  assert.equal(out.testable, false);
  assert.deepEqual(out.suggestions, []);
  assert.match(out.rejectionReason, /current time/);
});

test("suggestForResult rejects a malformed result instead of guessing", () => {
  assert.throws(() => suggestForResult(GET_INITIALS, null), TypeError);
  assert.throws(() => suggestForResult(GET_INITIALS, { rows: "no" }), TypeError);
});

test("an object-valued boundary probe is offered no guard, not a condition that can never fire (B1)", async () => {
  const run = await runWithGuards(READ_POSTCODE);
  const boundaryId = "readPostcode:standard:user:boundary";
  assert.deepEqual(
    run.suggestions.suggestions.filter((s) => s.assumptionId === boundaryId),
    [],
    "the boundary row gets no suggestion: its breaking value is the object {id: 1}",
  );
  assert.ok(
    !run.suggestions.suggestions.some((s) => s.guard === "if (user === 0) return undefined;"),
    "no suggestion is the old === 0 fallback, which cannot match an object input",
  );
  const without = run.suggestions.withoutSuggestion.filter(
    (entry) => entry.assumptionId === boundaryId,
  );
  assert.equal(without.length, 1);
  assert.match(without[0].reason, /no guard offered/);
  assert.equal(
    run.suggestions.counts.broke,
    run.suggestions.counts.suggested + run.suggestions.counts.withoutSuggestion,
  );
});

test("a boundary probe whose breaking value is unknown is offered no guard (B1)", () => {
  const id = "readPostcode:standard:user:boundary";
  const result = {
    functionName: "readPostcode",
    rows: [{ caseId: id, assumption: "Standard battery: a boundary value for user", status: "broke" }],
  };
  // No battery supplied, so the breaking value is unknown: the
  // suggester must not guess a condition for it.
  const outcome = suggestForResult(READ_POSTCODE, result);
  assert.deepEqual(outcome.suggestions, []);
  assert.equal(outcome.withoutSuggestion.length, 1);
  assert.match(outcome.withoutSuggestion[0].reason, /no guard offered/);
});

test("probe guards are built from the breaking value's shape, as a class (B1)", () => {
  const outcomeFor = (source, functionName, param, probe, value) => {
    const id = `${functionName}:standard:${param}:${probe}`;
    const result = {
      functionName,
      rows: [{ caseId: id, assumption: "Standard battery probe", status: "broke" }],
    };
    const battery = { cases: [{ id, args: [value] }] };
    return suggestForResult(source, result, { battery });
  };
  // A scalar boundary value still gets its exact-value guard: the
  // fix removes guessed conditions, not real ones.
  const scalar = outcomeFor(READ_POSTCODE, "readPostcode", "user", "boundary", 0);
  assert.equal(scalar.suggestions.length, 1);
  assert.equal(scalar.suggestions[0].guard, "if (user === 0) return undefined;");
  // A unicode probe whose breaking value is an object gets no
  // guard: the old string-only condition could never fire for it.
  const unicodeObject = outcomeFor(
    READ_POSTCODE, "readPostcode", "user", "unicode",
    { address: { postcode: "héllo wörld 😀" } },
  );
  assert.deepEqual(unicodeObject.suggestions, []);
  assert.equal(unicodeObject.withoutSuggestion.length, 1);
  // A huge probe whose breaking value is a bounded number (a date
  // probe's far-future timestamp) gets the exact-value guard, not
  // a threshold the value itself does not clear.
  const hugeNumber = outcomeFor(
    "function stamp(t) { return t + 1; }", "stamp", "t", "huge", 253402300799999,
  );
  assert.equal(hugeNumber.suggestions.length, 1);
  assert.equal(
    hugeNumber.suggestions[0].guard,
    "if (t === 253402300799999) return undefined;",
  );
});

test("verification is per-suggestion: one guard cannot mask another (B2)", async () => {
  const entry = entryFor(READ_POSTCODE, "missing-address");
  const boundaryId = "readPostcode:standard:user:boundary";
  const cases = [
    { id: entry.id, assumption: entry.assumption, args: [{}] },
    { id: boundaryId, assumption: "Standard battery: a boundary value for user", args: [{ id: 1 }] },
  ];
  const result = await runCases(READ_POSTCODE, cases);
  assert.deepEqual(result.rows.map((r) => r.status), ["broke", "broke"]);
  // The useless guard is supplied by hand here, as a caller could:
  // B1 stops the suggester offering it, and this test proves the
  // verifier itself also refuses to credit it — defence in depth
  // against the same false-reassurance failure.
  const suggestions = [
    {
      assumptionId: entry.id, assumption: entry.assumption,
      guard: "if (!user || !user.address) return undefined;",
    },
    {
      assumptionId: boundaryId, assumption: "Standard battery: a boundary value for user",
      guard: "if (user === 0) return undefined;",
    },
  ];
  const verification = await verifyGuards(READ_POSTCODE, suggestions, cases, { result });
  assert.equal(verification.identicalCases, true);
  const working = verification.verifications.find((v) => v.assumptionId === entry.id);
  assert.equal(working.flipped, true, "the missing-address guard flips on its own");
  const masked = verification.verifications.find((v) => v.assumptionId === boundaryId);
  // In the combined run the boundary row held — the missing-address
  // guard fired first for {id: 1} — and that combined outcome is
  // still reported, as supplementary data only.
  assert.equal(masked.combinedAfter, "held");
  // The verdict itself comes from the isolated re-run, where the
  // === 0 guard is the only guard present and the row still broke.
  assert.equal(masked.after, "broke");
  assert.equal(masked.flipped, false);
});

test("runWithGuards verdicts hold for each guard on its own", async () => {
  const run = await runWithGuards(READ_POSTCODE);
  const entry = entryFor(READ_POSTCODE, "missing-address");
  const mine = run.verifications.find((v) => v.assumptionId === entry.id);
  assert.equal(mine.before, "broke");
  assert.equal(mine.after, "held");
  assert.equal(mine.flipped, true);
  // Every flipped verdict in the run is also held in isolation by
  // construction; no verification is missing its combined outcome.
  for (const verification of run.verifications) {
    assert.ok("combinedAfter" in verification);
    if (verification.flipped) assert.equal(verification.after, "held");
  }
});
