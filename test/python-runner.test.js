// Python runner shim, battery value mapping and guard template
// tests. Run with: npm test
//
// These tests pin the Python execution stages (card 170): the
// value mapping between the battery's JavaScript values and
// Python's (src/runner/python-values.js), the runner that drives
// the Python shim subprocess (src/runner/python-sandbox.js over
// src/runner/python-shim.py), the Python battery's values stage
// (src/battery/python.js), and the Python guard templates
// (src/guard/python.js). The corpus section executes a
// representative sample of the locked Python benchmark corpus
// through the shim, copied verbatim into
// test/fixtures/python-corpus-sample.py so the tests stay
// hermetic, and pins the outcomes the corpus's ground truth
// records, including the stateful mutable-default case, which
// only comes out right when cases run in recorded order inside
// one process.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  PythonValueError,
  decodePythonValue,
  encodePythonValue,
} from "../src/runner/python-values.js";
import {
  runPythonCases,
  runPythonSingle,
} from "../src/runner/python-sandbox.js";
import {
  generatePythonBattery,
  runPythonBattery,
} from "../src/battery/python.js";
import {
  coveredPythonGuardClasses,
  suggestPythonForResult,
} from "../src/guard/python.js";
import {
  executePython,
  guardPython,
  pythonAdapter,
  valuesPython,
} from "../src/language/python.js";
import { adapterForFile } from "../src/language/adapter.js";

const TAG = "__blindMergeType";

// One function's own source out of the corpus sample fixture.
const fixture = readFileSync(
  new URL("./fixtures/python-corpus-sample.py", import.meta.url),
  "utf8",
);
function defSource(name) {
  const start = fixture.indexOf(`def ${name}(`);
  assert.ok(start >= 0, `fixture carries ${name}`);
  const rest = fixture.slice(start);
  const next = rest.indexOf("\ndef ", 1);
  return (next === -1 ? rest : rest.slice(0, next)).trimEnd() + "\n";
}

// ---------------------------------------------------------------------------
// Value mapping
// ---------------------------------------------------------------------------

test("value mapping carries the shared tags and Python's types", () => {
  assert.equal(encodePythonValue(null), null);
  assert.deepEqual(encodePythonValue(undefined), { [TAG]: "undefined" });
  assert.deepEqual(encodePythonValue(NaN), { [TAG]: "NaN" });
  assert.deepEqual(encodePythonValue(Infinity), { [TAG]: "Infinity" });
  assert.deepEqual(encodePythonValue(10n), { [TAG]: "bigint", value: "10" });
  assert.deepEqual(
    encodePythonValue(new Date("2026-01-15T00:00:00.000Z")),
    { [TAG]: "date", value: "2026-01-15T00:00:00.000Z" },
  );

  assert.equal(decodePythonValue(null), null);
  assert.ok(Number.isNaN(decodePythonValue({ [TAG]: "NaN" })));
  assert.equal(decodePythonValue({ [TAG]: "bigint", value: "10" }), 10n);
  assert.deepEqual(decodePythonValue({ [TAG]: "tuple", items: [1, "a"] }), [1, "a"]);
  assert.deepEqual(decodePythonValue({ [TAG]: "set", items: [1, 3] }), [1, 3]);
  assert.deepEqual(
    decodePythonValue({ [TAG]: "bytes", value: "aGk=" }),
    new Uint8Array([104, 105]),
  );
  assert.equal(decodePythonValue({ [TAG]: "decimal", value: "1.25" }), 1.25);
  assert.equal(decodePythonValue({ [TAG]: "fraction", value: "3/4" }), 0.75);
  const dateOnly = decodePythonValue({ [TAG]: "date", value: "2026-01-15" });
  assert.ok(dateOnly instanceof Date);
  assert.equal(dateOnly.getTime(), Date.UTC(2026, 0, 15));
  assert.equal(
    decodePythonValue({ [TAG]: "python-object", type: "object", repr: "<x>" }),
    "<x>",
  );
});

test("value mapping refuses values with no Python equivalent", () => {
  assert.throws(() => encodePythonValue(() => 1), PythonValueError);
  assert.throws(() => encodePythonValue(Symbol("s")), PythonValueError);
  assert.throws(() => encodePythonValue(new Date(NaN)), PythonValueError);
});

// ---------------------------------------------------------------------------
// Runner: the shared result shape over the shim
// ---------------------------------------------------------------------------

test("runPythonCases returns held and broke rows in the shared shape", async () => {
  const source = "def add(a, b):\n    return a + b\n";
  const result = await runPythonCases(source, [
    { id: "ok", args: [1, 2], expected: 3 },
    { id: "wrong", args: [1, 2], expected: 4 },
  ]);
  assert.equal(result.functionName, "add");
  assert.equal(result.rejected, false);
  assert.equal(result.rows[0].status, "held");
  assert.equal(result.rows[0].outcome, "returned");
  assert.equal(result.rows[0].value, 3);
  assert.equal(result.rows[1].status, "broke");
  assert.equal(result.rows[1].outcome, "unexpected-output");
  assert.deepEqual(result.summary, { inputs: 2, assumptionsTested: 2, assumptionsHeld: 1 });
});

test("runPythonCases reports a throw with Python's error name", async () => {
  const source = "def div(a, b):\n    return a / b\n";
  const row = await runPythonSingle(source, [1, 0]);
  assert.equal(row.status, "broke");
  assert.equal(row.outcome, "threw");
  assert.match(row.output, /ZeroDivisionError/);
});

test("runPythonCases carries Python's own types back as values", async () => {
  const pair = await runPythonSingle("def pair(a, b):\n    return (a, b)\n", [1, 2]);
  assert.deepEqual(pair.value, [1, 2]);
  const uniq = await runPythonSingle("def uniq(xs):\n    return set(xs)\n", [[3, 1, 3]]);
  assert.deepEqual(uniq.value, [1, 3]);
  const day = await runPythonSingle(
    "def make_day(y, m, d):\n    return date(y, m, d)\n",
    [2026, 1, 15],
  );
  assert.ok(day.value instanceof Date);
  assert.equal(day.value.getTime(), Date.UTC(2026, 0, 15));
  const none = await runPythonSingle("def nothing(x):\n    return None\n", [1]);
  assert.equal(none.status, "held");
  assert.equal(none.value, null);
  assert.equal(none.output, "null");
});

test("a case that overruns its time limit lands as a timed-out row", async () => {
  const source = "def spin(x):\n    while True:\n        pass\n";
  const row = await runPythonSingle(source, [1], { timeoutMs: 200 });
  assert.equal(row.status, "broke");
  assert.equal(row.outcome, "timed-out");
});

test("a call Python refuses to bind is could-not-run, never held or broke", async () => {
  const source = "def add(a, b):\n    return a + b\n";
  const result = await runPythonCases(source, [{ id: "short", args: [1] }]);
  const row = result.rows[0];
  assert.equal(row.status, "rejected");
  assert.equal(row.outcome, "could-not-run");
  assert.equal(row.rejectionCode, "could-not-run");
  // The could-not-run row moves no count either way.
  assert.deepEqual(result.summary, { inputs: 1, assumptionsTested: 0, assumptionsHeld: 0 });
});

test("an unmappable argument is could-not-run and the rest of the batch still runs", async () => {
  const source = "def add(a, b):\n    return a + b\n";
  const result = await runPythonCases(source, [
    { id: "fn", args: [() => 1, 2] },
    { id: "ok", args: [1, 2], expected: 3 },
  ]);
  assert.equal(result.rows[0].outcome, "could-not-run");
  assert.equal(result.rows[1].status, "held");
  assert.deepEqual(result.summary, { inputs: 2, assumptionsTested: 1, assumptionsHeld: 1 });
});

test("the purity screen still turns a function away before the shim runs", async () => {
  const source = "def read_it(path):\n    return open(path).read()\n";
  const result = await runPythonCases(source, [{ args: ["x"] }]);
  assert.equal(result.rejected, true);
  assert.equal(result.rows.length, 0);
});

// ---------------------------------------------------------------------------
// The locked corpus, executed through the shim
// ---------------------------------------------------------------------------

test("corpus: get_initials holds on a full name and throws on the missing part", async () => {
  const source = defSource("get_initials");
  const held = await runPythonSingle(source, ["Ada Lovelace"]);
  assert.equal(held.status, "held");
  assert.equal(held.value, "AL");
  const missing = await runPythonSingle(source, ["Ada"]);
  assert.equal(missing.status, "broke");
  assert.equal(missing.outcome, "threw");
  assert.match(missing.output, /IndexError/);
  const repeated = await runPythonSingle(source, ["Ada  Lovelace"]);
  assert.equal(repeated.status, "broke");
  assert.match(repeated.output, /IndexError/);
});

test("corpus: average divides by zero on the empty list", async () => {
  const source = defSource("average");
  const held = await runPythonSingle(source, [[1, 2, 3]]);
  assert.equal(held.status, "held");
  assert.equal(held.value, 2);
  const empty = await runPythonSingle(source, [[]]);
  assert.equal(empty.status, "broke");
  assert.match(empty.output, /ZeroDivisionError/);
});

test("corpus: round_half_up rounds 2.5 down (banker's rounding)", async () => {
  const source = defSource("round_half_up");
  const result = await runPythonCases(source, [
    { id: "half", args: [2.5], expected: 3 },
    { id: "down", args: [2.4], expected: 2 },
  ]);
  assert.equal(result.rows[0].status, "broke");
  assert.equal(result.rows[0].outcome, "unexpected-output");
  assert.equal(result.rows[0].output, "2");
  assert.equal(result.rows[1].status, "held");
});

test("corpus: calculate_age is a year out before the birthday", async () => {
  const source = defSource("calculate_age");
  const dob = new Date(Date.UTC(2000, 5, 15));
  const before = await runPythonCases(source, [
    { id: "before", args: [dob, new Date(Date.UTC(2026, 5, 14))], expected: 25 },
    { id: "on", args: [dob, new Date(Date.UTC(2026, 5, 15))], expected: 26 },
  ]);
  assert.equal(before.rows[0].status, "broke");
  assert.equal(before.rows[0].output, "26");
  assert.equal(before.rows[1].status, "held");
});

test("corpus: get_city throws KeyError when there is no address", async () => {
  const source = defSource("get_city");
  const held = await runPythonSingle(source, [{ address: { city: "London" } }]);
  assert.equal(held.status, "held");
  assert.equal(held.value, "London");
  const missing = await runPythonSingle(source, [{}]);
  assert.equal(missing.status, "broke");
  assert.match(missing.output, /KeyError/);
});

test("corpus: add_to_basket's mutable default persists in recorded order", async () => {
  const source = defSource("add_to_basket");
  const result = await runPythonCases(source, [
    { id: "first", args: ["a"] },
    { id: "second", args: ["b"] },
  ]);
  // The corpus's caution, pinned: called in this order, the
  // second call's basket still holds the first call's item,
  // because the default list is one object across calls.
  assert.deepEqual(result.rows[0].value, ["a"]);
  assert.deepEqual(result.rows[1].value, ["a", "b"]);
});

test("corpus: copy_config returns an equal config, and the controls hold", async () => {
  const copied = await runPythonCases(defSource("copy_config"), [
    { id: "cfg", args: [{ nested: { count: 1 } }], expected: { nested: { count: 1 } } },
  ]);
  assert.equal(copied.rows[0].status, "held");
  const even = await runPythonCases(defSource("is_even"), [
    { id: "four", args: [4], expected: true },
    { id: "three", args: [3], expected: false },
  ]);
  assert.ok(even.rows.every((row) => row.status === "held"));
  const clamped = await runPythonSingle(defSource("clamp"), [15, 0, 10]);
  assert.equal(clamped.status, "held");
  assert.equal(clamped.value, 10);
});

// ---------------------------------------------------------------------------
// Values stage: the Python battery
// ---------------------------------------------------------------------------

test("generatePythonBattery builds the baseline and the standard probes", () => {
  const battery = generatePythonBattery(defSource("get_initials"));
  assert.equal(battery.testable, true);
  assert.equal(battery.functionName, "get_initials");
  assert.deepEqual(battery.baselineArgs, ["Ada Lovelace"]);
  assert.equal(battery.counts.targeted, 0);
  const none = battery.cases.find((entry) => entry.id === "get_initials:standard:full_name:null");
  assert.ok(none);
  assert.equal(none.inputClass, "none-input");
  assert.deepEqual(none.args, [null]);
  const repeated = battery.cases.find(
    (entry) => entry.id === "get_initials:standard:full_name:repeated-space",
  );
  assert.ok(repeated);
  assert.equal(repeated.inputClass, "repeated-space");
});

test("generatePythonBattery reads a literal default as the baseline", () => {
  const battery = generatePythonBattery(defSource("add_to_basket"));
  assert.equal(battery.testable, true);
  assert.deepEqual(battery.baselineArgs[1], []);
  const average = generatePythonBattery(defSource("average"));
  assert.deepEqual(average.baselineArgs, [[1, 2, 3]]);
  const empty = average.cases.find((entry) => entry.id === "average:standard:numbers:empty");
  assert.ok(empty);
  assert.equal(empty.inputClass, "empty-list");
});

test("generatePythonBattery turns an impure function away", () => {
  const battery = generatePythonBattery("def read_it(path):\n    return open(path).read()\n");
  assert.equal(battery.testable, false);
  assert.equal(battery.cases.length, 0);
});

// ---------------------------------------------------------------------------
// Guard templates
// ---------------------------------------------------------------------------

test("suggestPythonForResult offers the template for a covered class", async () => {
  const source = defSource("average");
  const { battery, result } = await runPythonBattery(source);
  const suggested = suggestPythonForResult(source, result, { battery });
  const emptyList = suggested.suggestions.find((entry) => entry.inputClass === "empty-list");
  assert.ok(emptyList);
  assert.equal(emptyList.guard, "if not numbers: return 0");
  const noneInput = suggested.suggestions.find((entry) => entry.inputClass === "none-input");
  assert.ok(noneInput);
  assert.equal(noneInput.guard, "if numbers is None: return 0");
  assert.equal(
    suggested.counts.suggested + suggested.counts.withoutSuggestion,
    suggested.counts.broke,
  );
});

test("suggestPythonForResult lists a class with no template instead of inventing a guard", async () => {
  const source = defSource("get_initials");
  const { battery, result } = await runPythonBattery(source);
  const suggested = suggestPythonForResult(source, result, { battery });
  const repeated = suggested.withoutSuggestion.find(
    (entry) => entry.inputClass === "repeated-space",
  );
  assert.ok(repeated);
  assert.match(repeated.reason, /no Python guard template/);
  const noneInput = suggested.suggestions.find((entry) => entry.inputClass === "none-input");
  assert.ok(noneInput);
  assert.equal(noneInput.guard, 'if full_name is None: return ""');
});

test("the covered guard classes are the templated ones", () => {
  const covered = coveredPythonGuardClasses();
  assert.ok(covered.includes("none-input"));
  assert.ok(covered.includes("empty-list"));
  assert.ok(!covered.includes("repeated-space"));
});

// ---------------------------------------------------------------------------
// Language module: stages present, adapter registered
// ---------------------------------------------------------------------------

test("the Python stages are exported from the language module, registered", () => {
  assert.equal(executePython, runPythonCases);
  assert.equal(valuesPython, generatePythonBattery);
  assert.equal(guardPython, suggestPythonForResult);
  // Registration landed as its own change (card 203) once every
  // stage existed: a .py file routes to the Python adapter.
  assert.equal(adapterForFile("mod.py"), pythonAdapter);
});
