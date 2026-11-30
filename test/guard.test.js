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
