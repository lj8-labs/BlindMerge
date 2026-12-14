// C# harness runner tests. Run with: npm test
//
// These tests cover src/runner/csharp.js, the C# execution
// engine that follows the Java harness pattern: they need a
// .NET SDK (dotnet), skip their execution tests on a machine
// without one, and reproduce the locked C# corpus outcomes
// through the harness on a machine with one. The harness module
// and the purity screen both export an analyseCSharpSource, so
// the harness one is imported here under its own name where
// both are needed; this file only needs the harness one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  analyseCSharpSource,
  findCSharpToolchain,
  runCSharpCases,
  runCSharpSingle,
} from "../src/runner/csharp.js";

const toolchain = await findCSharpToolchain();
const noSdk = toolchain ? false : "no .NET SDK (dotnet) found on this machine";

// ----------------------------------------------------------------
// Source shape (no SDK needed)
// ----------------------------------------------------------------

test("analyseCSharpSource reads the namespace and the public type", () => {
  const shape = analyseCSharpSource(
    "namespace App.Core;\n\npublic class Widget {\n  public static int F() { return 1; }\n}\n",
  );
  assert.equal(shape.namespaceName, "App.Core");
  assert.equal(shape.fileName, "Widget.cs");
  assert.deepEqual(shape.classNames, ["Widget"]);
});

test("analyseCSharpSource wraps a bare method in a generated class", () => {
  const shape = analyseCSharpSource("public static int Twice(int n) { return n * 2; }");
  assert.equal(shape.namespaceName, null);
  assert.equal(shape.fileName, "BlindMergeTarget.cs");
  assert.deepEqual(shape.classNames, ["BlindMergeTarget"]);
  assert.match(shape.unit, /public class BlindMergeTarget \{/);
  assert.match(shape.unit, /Twice/);
});

test("analyseCSharpSource gives a bare method the standard using directives", () => {
  // The card 183 gate defect: the generated unit carried no
  // using directives, so a bare method naming Math, DateTime,
  // List<T> or LINQ failed to compile whenever the pipeline fed
  // it per-function source. The unit now opens with the
  // standard floor an ordinary C# file carries.
  const shape = analyseCSharpSource("public static int Twice(int n) { return n * 2; }");
  assert.ok(
    shape.unit.startsWith(
      "using System;\nusing System.Collections.Generic;\nusing System.Globalization;\nusing System.Linq;\n",
    ),
    shape.unit,
  );
  // A whole-file source keeps its own text exactly: its own
  // usings are its own business.
  const whole = "using System;\n\npublic class W {\n  public static int F() { return 1; }\n}\n";
  assert.equal(analyseCSharpSource(whole).unit, whole);
});

// ----------------------------------------------------------------
// Toolchain absence
// ----------------------------------------------------------------

test("a run with an unusable explicit dotnet path is rejected, not crashed", async () => {
  const result = await runCSharpCases(
    "public class T { public static int F() { return 1; } }",
    "F",
    [{ args: [] }],
    { dotnetPath: "/nonexistent/dotnet" },
  );
  assert.equal(result.rejected, true);
  assert.equal(result.rejectionCode, "no-dotnet-toolchain");
});

// ----------------------------------------------------------------
// Execution
// ----------------------------------------------------------------

const SAMPLE = `
using System;
using System.Collections.Generic;

public enum Colour { Red, Green, Blue }

public class Sample {
    public static int Add(int a, int b) { return a + b; }
    public static string Shout(string s) { return s.ToUpperInvariant(); }
    public static int Boom(int n) {
        if (n < 0) throw new ArgumentException("negative");
        return n;
    }
    public static double Nan() { return double.NaN; }
    public static string Tricky() { return "quote \\" and \\\\n newline"; }
    public static string Pick(int n) { return "int"; }
    public static string Pick(string s) { return "string"; }
    public static int MaybeLoop(bool loop) {
        if (loop) { while (true) { } }
        return 7;
    }
    public static long DaysBetween(DateTime start, DateTime end) {
        return (long)(end - start).TotalDays;
    }
    public static int YearOf(DateTime date) { return date.Year; }
    public static int TotalLength(List<string> xs) {
        int total = 0;
        foreach (string x in xs) total += x.Length;
        return total;
    }
    public static int Lookup(Dictionary<string, int> m, string key) {
        int v;
        return m.TryGetValue(key, out v) ? v : -1;
    }
    public static decimal Tip(decimal amount) { return amount * 0.2m; }
    public static int? MaybeDouble(int? n) { return n == null ? null : n * 2; }
    public static string NameOf(Colour c) { return c.ToString(); }
    public static Colour Favourite() { return Colour.Blue; }
}

class Counter {
    private int count = 0;
    public int Next() { count += 1; return count; }
}
`;

test("a pure C# method executes against supplied inputs", { skip: noSdk }, async () => {
  const result = await runCSharpCases(SAMPLE, "Add", [
    { id: "adds", assumption: "Assumes two ints add up", args: [2, 3], expected: 5 },
    { id: "adds-wrong", assumption: "Assumes a wrong total", args: [2, 3], expected: 6 },
  ]);
  assert.equal(result.rejected, false);
  assert.equal(result.functionName, "Add");
  assert.deepEqual(result.rows.map((r) => r.status), ["held", "broke"]);
  assert.equal(result.rows[1].outcome, "unexpected-output");
  assert.deepEqual(result.summary, { inputs: 2, assumptionsTested: 2, assumptionsHeld: 1 });
});

test("a bare method naming Math, DateTime, List and LINQ executes in the generated unit", { skip: noSdk }, async () => {
  // Per-function source is what the scan pipeline feeds the
  // runner: no compilation unit, no usings of its own. Before
  // the generated unit carried the standard using floor, every
  // one of these failed to compile through that path (the card
  // 183 gate counted nine corpus functions unscanned for it).
  const rounded = await runCSharpSingle(
    "public static double RoundPrice(double price) { return Math.Round(price, 2); }",
    "RoundPrice",
    [2.567],
  );
  assert.equal(rounded.status, "held");
  assert.equal(rounded.value, 2.57);

  const recent = await runCSharpSingle(
    "public static int CountRecent(List<DateTime> dates) { return dates.Count(d => d >= new DateTime(2026, 1, 1)); }",
    "CountRecent",
    [["2020-06-01", "2026-06-01", "2027-01-01"]],
  );
  assert.equal(recent.status, "held");
  assert.equal(recent.value, 2);

  const parsed = await runCSharpSingle(
    "public static double ParsePrice(string text) { return double.Parse(text, CultureInfo.InvariantCulture) * 2; }",
    "ParsePrice",
    ["1.5"],
  );
  assert.equal(parsed.status, "held");
  assert.equal(parsed.value, 3);
});

test("strings, exceptions and NaN cross the boundary faithfully", { skip: noSdk }, async () => {
  const shout = await runCSharpSingle(SAMPLE, "Shout", ["hi"]);
  assert.equal(shout.status, "held");
  assert.equal(shout.value, "HI");

  const boom = await runCSharpSingle(SAMPLE, "Boom", [-1]);
  assert.equal(boom.status, "broke");
  assert.equal(boom.outcome, "threw");
  assert.match(boom.output, /threw ArgumentException: negative/);

  const nan = await runCSharpCases(SAMPLE, "Nan", [{ args: [], expected: NaN }]);
  assert.equal(nan.rows[0].status, "held");
  assert.ok(Number.isNaN(nan.rows[0].value));

  const tricky = await runCSharpSingle(SAMPLE, "Tricky", []);
  assert.equal(tricky.value, 'quote " and \\n newline');
});

test("overloads resolve by the arguments that fit", { skip: noSdk }, async () => {
  const byInt = await runCSharpSingle(SAMPLE, "Pick", [7]);
  assert.equal(byInt.value, "int");
  const byString = await runCSharpSingle(SAMPLE, "Pick", ["x"]);
  assert.equal(byString.value, "string");
});

test("an instance method runs on an instance the harness creates", { skip: noSdk }, async () => {
  const row = await runCSharpSingle(SAMPLE, "Next", []);
  assert.equal(row.status, "held");
  assert.equal(row.value, 1);
});

test("dates, lists, dictionaries, decimals, nullables and enums marshal from JSON values", { skip: noSdk }, async () => {
  const days = await runCSharpSingle(SAMPLE, "DaysBetween", [
    "2026-01-01T00:00:00Z",
    "2026-01-04T00:00:00Z",
  ]);
  assert.equal(days.value, 3);
  const year = await runCSharpSingle(SAMPLE, "YearOf", ["2026-12-13"]);
  assert.equal(year.value, 2026);
  const total = await runCSharpSingle(SAMPLE, "TotalLength", [["ab", "cde"]]);
  assert.equal(total.value, 5);
  const found = await runCSharpSingle(SAMPLE, "Lookup", [{ a: 41, b: 42 }, "b"]);
  assert.equal(found.value, 42);
  const tip = await runCSharpSingle(SAMPLE, "Tip", [10.5]);
  assert.equal(tip.value, 2.1);
  const doubled = await runCSharpSingle(SAMPLE, "MaybeDouble", [21]);
  assert.equal(doubled.value, 42);
  const nothing = await runCSharpSingle(SAMPLE, "MaybeDouble", [null]);
  assert.equal(nothing.status, "held");
  assert.equal(nothing.value, null);
  const named = await runCSharpSingle(SAMPLE, "NameOf", ["Green"]);
  assert.equal(named.value, "Green");
  const favourite = await runCSharpSingle(SAMPLE, "Favourite", []);
  assert.equal(favourite.value, "Blue");
});

test("a case that cannot become the declared types is could-not-run", { skip: noSdk }, async () => {
  const result = await runCSharpCases(SAMPLE, "Add", [
    { id: "fits", assumption: "Assumes ints add", args: [1, 2], expected: 3 },
    { id: "string-arg", assumption: "Assumes ints add", args: ["x", 2] },
    { id: "null-arg", assumption: "Assumes ints add", args: [null, 2] },
    { id: "decimal-arg", assumption: "Assumes ints add", args: [1.5, 2] },
  ]);
  assert.deepEqual(
    result.rows.map((r) => r.outcome),
    ["returned", "could-not-run", "could-not-run", "could-not-run"],
  );
  assert.equal(result.rows[1].status, "rejected");
  assert.equal(result.rows[1].rejectionCode, "type-mismatch");
  // Could-not-run rows are inputs, but they test nothing: the
  // assumption's counts rest on the one case that actually ran.
  assert.deepEqual(result.summary, { inputs: 4, assumptionsTested: 1, assumptionsHeld: 1 });
});

test("a case past the time limit lands as timed out and the run goes on", { skip: noSdk }, async () => {
  const result = await runCSharpCases(
    SAMPLE,
    "MaybeLoop",
    [
      { id: "loops", args: [true] },
      { id: "returns", args: [false], expected: 7 },
    ],
    { timeoutMs: 300 },
  );
  assert.equal(result.rows[0].status, "broke");
  assert.equal(result.rows[0].outcome, "timed-out");
  assert.equal(result.rows[1].status, "held");
});

test("a source that does not compile rejects the function with the reason", { skip: noSdk }, async () => {
  const result = await runCSharpCases(
    "public class Broken { public static int F() { return missing; } }",
    "F",
    [{ args: [] }],
  );
  assert.equal(result.rejected, true);
  assert.equal(result.rejectionCode, "compile-failed");
  assert.match(result.rejectionReason, /did not compile/);
});

test("a method that is not in the source rejects the function", { skip: noSdk }, async () => {
  const result = await runCSharpCases(SAMPLE, "NotThere", [{ args: [] }]);
  assert.equal(result.rejected, true);
  assert.equal(result.rejectionCode, "method-not-found");
});

test("a bare method source runs through the generated wrapper class", { skip: noSdk }, async () => {
  const row = await runCSharpSingle(
    "public static int Twice(int n) { return n * 2; }",
    "Twice",
    [21],
    {},
  );
  assert.equal(row.status, "held");
  assert.equal(row.value, 42);
});

// ----------------------------------------------------------------
// The locked corpus, reproduced through the harness
// ----------------------------------------------------------------

const corpusDir = join(homedir(), "workspace", "blindmerge", "benchmark", "csharp");
const corpusPresent = existsSync(join(corpusDir, "BenchmarkFunctions.cs"));
const noCorpus = !corpusPresent
  ? "the locked C# benchmark corpus is not present on this machine"
  : noSdk;

test("the locked corpus outcomes reproduce through the harness", { skip: noCorpus }, async () => {
  const corpus = readFileSync(join(corpusDir, "BenchmarkFunctions.cs"), "utf8");

  // Buggy methods: the recorded wrong behaviour, exactly.
  const initials = await runCSharpCases(corpus, "GetInitials", [
    { args: ["Ada Lovelace"], expected: "AL" },
    { args: ["Madonna"] },
  ]);
  assert.equal(initials.rows[0].status, "held");
  assert.equal(initials.rows[1].outcome, "threw");
  assert.match(initials.rows[1].output, /IndexOutOfRangeException/);

  const words = await runCSharpCases(corpus, "CountWords", [
    { args: [""], expected: 1 },
    { args: ["hello  world"], expected: 3 },
    { args: ["one two three"], expected: 3 },
  ]);
  assert.deepEqual(words.rows.map((r) => r.status), ["held", "held", "held"]);

  const leap = await runCSharpCases(corpus, "IsLeapYear", [
    { args: [1900], expected: true },
    { args: [2024], expected: true },
    { args: [2023], expected: false },
  ]);
  assert.deepEqual(leap.rows.map((r) => r.status), ["held", "held", "held"]);

  const average = await runCSharpCases(corpus, "AverageInts", [
    { args: [[2147483647, 2147483647]], expected: -1 },
    { args: [[]] },
  ]);
  assert.equal(average.rows[0].status, "held");
  assert.equal(average.rows[1].outcome, "threw");
  assert.match(average.rows[1].output, /DivideByZeroException/);

  const max = await runCSharpSingle(corpus, "FindMax", [[-5, -2, -9]]);
  assert.equal(max.value, 0);

  const median = await runCSharpCases(corpus, "Median", [
    { args: [[3, 1, 2]], expected: 1 },
    { args: [[1, 2, 3, 4]], expected: 3 },
  ]);
  assert.deepEqual(median.rows.map((r) => r.status), ["held", "held"]);

  const factorial = await runCSharpSingle(corpus, "FactorialInt", [13]);
  assert.equal(factorial.value, 1932053504);

  const celsius = await runCSharpSingle(corpus, "CelsiusToFahrenheit", [1]);
  assert.equal(celsius.value, 33);

  const rounded = await runCSharpSingle(corpus, "RoundPrice", [1.005]);
  assert.equal(rounded.value, 1);

  const percent = await runCSharpSingle(corpus, "PercentOf", [1, 4]);
  assert.equal(percent.value, 0);

  const prime = await runCSharpSingle(corpus, "IsPrime", [25]);
  assert.equal(prime.value, true);

  const age = await runCSharpSingle(corpus, "CalculateAge", ["2000-12-01", "2026-11-29"]);
  assert.equal(age.value, 26);

  const month = await runCSharpCases(corpus, "AddOneMonth", [
    { args: ["2026-01-31"] },
    { args: ["2026-01-15"] },
  ]);
  assert.equal(month.rows[0].outcome, "threw");
  assert.match(month.rows[0].output, /ArgumentOutOfRangeException/);
  assert.match(String(month.rows[1].value), /^2026-02-15/);

  // Europe/London midnights around the March clock change are
  // 47 hours apart, not 48: the recorded DST behaviour.
  const days = await runCSharpCases(corpus, "DaysBetween", [
    { args: ["2026-03-28T00:00:00Z", "2026-03-29T23:00:00Z"], expected: 1 },
    { args: ["2026-01-01T00:00:00Z", "2026-01-08T00:00:00Z"], expected: 7 },
  ]);
  assert.deepEqual(days.rows.map((r) => r.status), ["held", "held"]);

  const formatted = await runCSharpSingle(corpus, "FormatDate", ["2026-01-15"]);
  assert.equal(formatted.value, "2026-00-15");

  const sorted = await runCSharpSingle(corpus, "SortDescending", [[3, 1, 2]]);
  assert.deepEqual(sorted.value, [3, 2, 1]);

  const unique = await runCSharpSingle(corpus, "UniqueInOrder", [["banana", "apple", "banana"]]);
  assert.deepEqual(unique.value, ["apple", "banana"]);

  // Clean controls: documented behaviour, including a long that
  // only crosses the boundary faithfully as a bigint.
  const gcd = await runCSharpSingle(corpus, "Gcd", [12, 18]);
  assert.equal(gcd.value, 6);
  const clamped = await runCSharpSingle(corpus, "Clamp", [15, 0, 10]);
  assert.equal(clamped.value, 10);
  const sum = await runCSharpSingle(corpus, "SumArray", [[2147483647, 2147483647]]);
  assert.equal(sum.value, 4294967294);
  const count = await runCSharpSingle(corpus, "CountChar", ["banana", "a"]);
  assert.equal(count.value, 3);
  const joined = await runCSharpSingle(corpus, "JoinWithComma", [["a", "b"]]);
  assert.equal(joined.value, "a,b");
  const searched = await runCSharpSingle(corpus, "LinearSearch", [[5, 3, 9], 3]);
  assert.equal(searched.value, 1);
  const exact = await runCSharpCases(corpus, "FactorialExact", [
    { args: [20], expected: 2432902008176640000n },
    { args: [0], expected: 1 },
  ]);
  assert.deepEqual(exact.rows.map((r) => r.status), ["held", "held"]);
  assert.equal(exact.rows[0].value, 2432902008176640000n);
});
