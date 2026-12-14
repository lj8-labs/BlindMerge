// C# extractor tests. Run with: npm test
//
// The C# extractor (src/extractor/extract-csharp.js) lists a C#
// method's assumptions in the shared assumption shape, read from
// the C# parse tree. These tests pin the entry points
// (screening, parse errors, compilation-unit extraction), one
// fixture per rule family with the guard or contract variant
// that must silence it, and the corpus self-check against the
// locked C# benchmark corpus: the extractor's claims over the
// corpus methods, scored against its 30 ground-truth entries.
// The self-check runs only when the corpus is present in the
// workspace (it is a locked Reviewer artefact, not part of this
// repo); the formal C# gate is a later Reviewer card, and its
// standard is 100 percent precision there.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  extractCSharpAssumptions,
  extractAllCSharp,
} from "../src/extractor/extract-csharp.js";
import { toHarnessClaims } from "../src/extractor/extract.js";
import { extractCSharp, csharpAdapter } from "../src/language/csharp.js";
import { adapterForFile } from "../src/language/adapter.js";

function classes(source) {
  const result = extractCSharpAssumptions(source);
  assert.equal(result.testable, true, `expected a testable result, got ${result.rejectionCode}`);
  return result.assumptions.map((entry) => entry.inputClass);
}

// ---------------------------------------------------------------------------
// Entry points: screen, parse errors, shapes
// ---------------------------------------------------------------------------

test("an impure C# method is turned away with the screen's reason, never a guessed list", () => {
  const result = extractCSharpAssumptions(
    "public static long Stamp() { return DateTime.Now.Ticks; }",
  );
  assert.equal(result.testable, false);
  assert.equal(result.status, "can't test this yet");
  assert.deepEqual(result.assumptions, []);
});

test("a method that does not parse is turned away, never extracted from", () => {
  const result = extractCSharpAssumptions("public static int Broken( { return 1; }");
  assert.equal(result.testable, false);
  assert.deepEqual(result.assumptions, []);
});

test("extractAllCSharp reads every method in a compilation unit, in source order", () => {
  const source = [
    "public class Sample {",
    "  public static bool First(int year) { return year % 4 == 0; }",
    "  public static int Second(int x) { return x; }",
    "}",
  ].join("\n");
  const results = extractAllCSharp(source);
  assert.deepEqual(results.map((result) => result.functionName), ["First", "Second"]);
  assert.deepEqual(
    results[0].assumptions.map((entry) => entry.inputClass),
    ["century-rule"],
  );
  assert.deepEqual(results[1].assumptions, []);
});

test("the language module exposes the extract stage, and the C# adapter is registered", () => {
  const viaModule = extractCSharp("public static bool Leap(int year) { return year % 4 == 0; }");
  assert.equal(viaModule.testable, true);
  assert.equal(viaModule.assumptions[0].inputClass, "century-rule");
  // Registration landed as its own change (card 205) once every
  // stage existed: .cs files route to the C# adapter.
  assert.equal(adapterForFile("example.cs"), csharpAdapter);
});

test("assumptions carry the shared shape the battery consumes", () => {
  const result = extractCSharpAssumptions(
    "public static bool Leap(int year) { return year % 4 == 0; }",
  );
  const [entry] = result.assumptions;
  assert.equal(entry.id, "Leap:leap-year-modulo-four-only:century-rule");
  assert.equal(entry.function, "Leap");
  assert.equal(entry.ruleId, "leap-year-modulo-four-only");
  assert.equal(entry.caseTemplate.id, entry.id);
  assert.equal(entry.caseTemplate.assumption, entry.assumption);
});

test("the contract is the XML doc comment: a contract-driven family fires with it and stays silent without it", () => {
  const body = "public static int[] SortDescending(int[] numbers) { Array.Sort(numbers); Array.Reverse(numbers); return numbers; }";
  const withDoc = [
    "/// <summary>",
    "/// Returns a new array with the numbers sorted from largest to smallest.",
    "/// The original array is left unchanged.",
    "/// </summary>",
    body,
  ].join("\n");
  assert.deepEqual(classes(withDoc), ["mutates-input"]);
  assert.deepEqual(classes(body), []);
});

// ---------------------------------------------------------------------------
// Split constructs
// ---------------------------------------------------------------------------

test("split-constructs: a counted split on a single space lists the two counting classes", () => {
  const source = [
    "/// <summary>",
    "/// Counts the words in a piece of text.",
    "/// Empty text has 0 words.",
    "/// </summary>",
    "public static int CountWords(string text) { return text.Split(' ').Length; }",
  ].join("\n");
  assert.deepEqual(classes(source), ["empty-text", "repeated-spaces"]);
});

test("split-constructs: a fixed part of a space split lists the missing part class, and a length guard silences it", () => {
  const source = [
    "/// <summary>",
    "/// Returns a person's initials from their name.",
    "/// Also works for a single first name.",
    "/// </summary>",
    "public static string GetInitials(string fullName) {",
    "  string[] parts = fullName.Trim().Split(' ');",
    "  return \"\" + char.ToUpper(parts[0][0]) + char.ToUpper(parts[1][0]);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["missing-second-part"]);
  const guarded = [
    "public static string GetInitials(string fullName) {",
    "  string[] parts = fullName.Trim().Split(' ');",
    "  if (parts.Length < 2) { return \"\" + char.ToUpper(parts[0][0]); }",
    "  return \"\" + char.ToUpper(parts[0][0]) + char.ToUpper(parts[1][0]);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(guarded), []);
});

test("split-constructs: reading only the first part lists nothing", () => {
  const source = "public static string First(string name) { string[] parts = name.Split(' '); return parts[0]; }";
  assert.deepEqual(classes(source), []);
});

test("split-constructs: index 1 of a dot split lists the three extension classes", () => {
  const source = "public static string Ext(string filename) { return filename.Split('.')[1]; }";
  assert.deepEqual(classes(source), ["multiple-dots", "no-dot", "dotfile"]);
});

// ---------------------------------------------------------------------------
// IndexOf and Substring
// ---------------------------------------------------------------------------

test("indexof-substring: the segment after the first dot lists both extension classes", () => {
  const source = [
    "/// <summary>",
    "/// Returns a file's extension without the dot.",
    "/// Returns an empty string when the file has no extension.",
    "/// </summary>",
    "public static string GetFileExtension(string filename) { return filename.Substring(filename.IndexOf('.') + 1); }",
  ].join("\n");
  assert.deepEqual(classes(source), ["multiple-dots", "no-extension"]);
});

test("indexof-substring: the segment after an @ lists the missing sign class", () => {
  const source = [
    "/// <summary>",
    "/// Returns the domain part of an email address, after the \"@\".",
    "/// Returns an empty string when the address contains no \"@\".",
    "/// </summary>",
    "public static string EmailDomain(string email) { return email.Substring(email.IndexOf('@') + 1); }",
  ].join("\n");
  assert.deepEqual(classes(source), ["missing-at-sign"]);
});

test("indexof-substring: a stored LastIndexOf result with a not-found guard lists nothing, and without the guard keeps the missing case", () => {
  const guarded = [
    "public static string Ext(string filename) {",
    "  int i = filename.LastIndexOf('.');",
    "  if (i == -1) { return \"\"; }",
    "  return filename.Substring(i + 1);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(guarded), []);
  const unguarded = [
    "public static string Ext(string filename) {",
    "  int i = filename.LastIndexOf('.');",
    "  return filename.Substring(i + 1);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(unguarded), ["no-extension"]);
});

// ---------------------------------------------------------------------------
// Substring surrogate split
// ---------------------------------------------------------------------------

test("substring-surrogate-split: a cut at a caller-supplied length lists the split class, and a rune aware cut silences it", () => {
  const source = [
    "/// <summary>",
    "/// Truncates text to at most maxLength characters.",
    "/// Text that already fits is returned unchanged.",
    "/// </summary>",
    "public static string Truncate(string text, int maxLength) {",
    "  if (text.Length <= maxLength) { return text; }",
    "  return text.Substring(0, maxLength);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["surrogate-pair-split"]);
  const aware = [
    "public static string Truncate(string text, int maxLength) {",
    "  var elements = new System.Collections.Generic.List<string>();",
    "  var enumerator = System.Globalization.StringInfo.GetTextElementEnumerator(text);",
    "  while (enumerator.MoveNext()) { elements.Add(enumerator.GetTextElement()); }",
    "  if (elements.Count <= maxLength) { return text; }",
    "  return string.Concat(elements.GetRange(0, maxLength));",
    "}",
  ].join("\n");
  assert.deepEqual(classes(aware), []);
});

// ---------------------------------------------------------------------------
// Character class scope
// ---------------------------------------------------------------------------

test("character-class-scope: char.IsDigit against an ASCII contract lists the wider digit class", () => {
  const source = [
    "/// <summary>",
    "/// Returns true when every character of the string is an ASCII",
    "/// digit (0 to 9). The empty string returns false.",
    "/// </summary>",
    "public static bool IsAllDigits(string text) {",
    "  if (text.Length == 0) { return false; }",
    "  for (int i = 0; i < text.Length; i++) {",
    "    if (!char.IsDigit(text[i])) { return false; }",
    "  }",
    "  return true;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["non-ascii-digits"]);
  const ranged = [
    "public static bool IsAllDigits(string text) {",
    "  if (text.Length == 0) { return false; }",
    "  for (int i = 0; i < text.Length; i++) {",
    "    char c = text[i];",
    "    if (c < '0' || c > '9') { return false; }",
    "  }",
    "  return true;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(ranged), []);
  const noContract = source.replace("an ASCII", "a");
  assert.deepEqual(classes(noContract), []);
});

// ---------------------------------------------------------------------------
// Leap year
// ---------------------------------------------------------------------------

test("leap-year-modulo-four-only: % 4 == 0 alone lists the century class, and the full rule silences it", () => {
  assert.deepEqual(
    classes("public static bool IsLeapYear(int year) { return year % 4 == 0; }"),
    ["century-rule"],
  );
  assert.deepEqual(
    classes("public static bool IsLeapYear(int year) { return year % 4 == 0 && (year % 100 != 0 || year % 400 == 0); }"),
    [],
  );
});

// ---------------------------------------------------------------------------
// Division and integer overflow
// ---------------------------------------------------------------------------

test("division: division by a parameter array's Length lists the empty class, and a length guard silences it", () => {
  const source = [
    "public static long AverageLongs(int[] numbers) {",
    "  long total = 0;",
    "  foreach (int n in numbers) { total += n; }",
    "  return total / numbers.Length;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["empty-array"]);
  const guarded = [
    "public static long AverageLongs(int[] numbers) {",
    "  if (numbers.Length == 0) { return 0; }",
    "  long total = 0;",
    "  foreach (int n in numbers) { total += n; }",
    "  return total / numbers.Length;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(guarded), []);
});

test("integer-overflow: an int sum accumulated in a loop lists the overflow class beside the division class", () => {
  const source = [
    "/// <summary>",
    "/// Returns the average of a list of integers.",
    "/// Returns 0 for an empty list.",
    "/// </summary>",
    "public static int AverageInts(int[] numbers) {",
    "  int total = 0;",
    "  foreach (int n in numbers) { total += n; }",
    "  return total / numbers.Length;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["empty-array", "sum-overflow"]);
  const longSum = [
    "public static long SumArray(int[] numbers) {",
    "  long total = 0;",
    "  foreach (int n in numbers) { total += n; }",
    "  return total;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(longSum), []);
});

test("integer-overflow: an int product accumulated in a loop lists the overflow class, and a long accumulator silences it", () => {
  const source = "public static int FactorialInt(int n) { int result = 1; for (int i = 2; i <= n; i++) { result *= i; } return result; }";
  assert.deepEqual(classes(source), ["int-overflow"]);
  const exact = "public static long FactorialExact(int n) { long result = 1; for (int i = 2; i <= n; i++) { result *= i; } return result; }";
  assert.deepEqual(classes(exact), []);
});

// ---------------------------------------------------------------------------
// Modulo sign and the zero-seeded maximum
// ---------------------------------------------------------------------------

test("modulo-sign: % 2 == 1 lists the negative class, and % 2 == 0 stays silent", () => {
  assert.deepEqual(
    classes("public static bool IsOdd(int n) { return n % 2 == 1; }"),
    ["negative-modulo"],
  );
  assert.deepEqual(
    classes("public static bool IsEven(int n) { return n % 2 == 0; }"),
    [],
  );
});

test("zero-seeded-max: a maximum seeded with 0 lists the all-negative class, and seeding from the first element silences it", () => {
  const source = [
    "public static int FindMax(int[] numbers) {",
    "  int max = 0;",
    "  foreach (int n in numbers) { if (n > max) { max = n; } }",
    "  return max;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["all-negative-input"]);
  const seeded = [
    "public static int FindMax(int[] numbers) {",
    "  int max = numbers[0];",
    "  foreach (int n in numbers) { if (n > max) { max = n; } }",
    "  return max;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(seeded), []);
});

// ---------------------------------------------------------------------------
// Middle index, integer division, division before multiplication,
// scaled rounding
// ---------------------------------------------------------------------------

test("middle-index-without-sort: the middle element read with no sort lists both classes, and a sort silences them", () => {
  const source = [
    "public static double Median(int[] numbers) {",
    "  int mid = numbers.Length / 2;",
    "  return numbers[mid];",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["unsorted-input", "even-length"]);
  const sorted = [
    "public static double Median(int[] numbers) {",
    "  Array.Sort(numbers);",
    "  int mid = numbers.Length / 2;",
    "  return numbers[mid];",
    "}",
  ].join("\n");
  assert.deepEqual(classes(sorted), []);
});

test("integer-division: integer arithmetic returning a double lists the cut fraction class, and a double literal silences it", () => {
  assert.deepEqual(
    classes("public static double CelsiusToFahrenheit(int celsius) { return celsius * 9 / 5 + 32; }"),
    ["integer-division"],
  );
  assert.deepEqual(
    classes("public static double CelsiusToFahrenheit(int celsius) { return celsius * 9.0 / 5 + 32; }"),
    [],
  );
});

test("division-before-multiplication: part / total * 100 lists the early division class, and scaling first silences it", () => {
  assert.deepEqual(
    classes("public static int PercentOf(int part, int total) { return part / total * 100; }"),
    ["division-before-multiplication"],
  );
  assert.deepEqual(
    classes("public static int PercentOf(int part, int total) { return part * 100 / total; }"),
    [],
  );
});

test("math-round-scaling: Math.Round over a value scaled by 100 lists the halfway class, and another rounding shape silences it", () => {
  assert.deepEqual(
    classes("public static double RoundPrice(double amount) { return Math.Round(amount * 100) / 100.0; }"),
    ["floating-point-halfway"],
  );
  assert.deepEqual(
    classes("public static double RoundPrice(double amount) { return Math.Floor(amount * 100 + 0.5) / 100.0; }"),
    [],
  );
});

// ---------------------------------------------------------------------------
// Bounded divisor loop
// ---------------------------------------------------------------------------

test("bounded-divisor-loop: a divisor loop bounded by a constant lists the incomplete check class, and a square bound silences it", () => {
  const source = [
    "public static bool IsPrime(int n) {",
    "  for (int i = 2; i <= 3; i++) {",
    "    if (n % i == 0) { return n == i; }",
    "  }",
    "  return true;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["incomplete-divisor-check"]);
  const squared = [
    "public static bool IsPrime(int n) {",
    "  for (int i = 2; i * i <= n; i++) {",
    "    if (n % i == 0) { return false; }",
    "  }",
    "  return true;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(squared), []);
});

// ---------------------------------------------------------------------------
// Dates: age, DateTime month steps, day counts, month numbering
// ---------------------------------------------------------------------------

test("year-difference-age: a difference of years alone lists the birthday class, and a month comparison silences it", () => {
  const source = [
    "/// <summary>Returns a person's age in whole years on the given date.</summary>",
    "public static int CalculateAge(DateTime dateOfBirth, DateTime today) {",
    "  return today.Year - dateOfBirth.Year;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["birthday-boundary"]);
  const adjusted = [
    "public static int CalculateAge(DateTime dateOfBirth, DateTime today) {",
    "  int age = today.Year - dateOfBirth.Year;",
    "  if (today.Month < dateOfBirth.Month) { age--; }",
    "  return age;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(adjusted), []);
});

test("datetime-month-add: building a DateTime with the month stepped by one lists the overflow class, and AddMonths silences it", () => {
  const source = [
    "/// <summary>",
    "/// Returns a new DateTime one calendar month after the given date,",
    "/// clamped to the end of the target month when that month is shorter.",
    "/// </summary>",
    "public static DateTime AddOneMonth(DateTime date) {",
    "  return new DateTime(date.Year, date.Month + 1, date.Day);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["month-end-overflow"]);
  const added = [
    "public static DateTime AddOneMonth(DateTime date) {",
    "  return date.AddMonths(1);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(added), []);
});

test("timespan-total-days: the TotalDays of a span between two dates lists the daylight-saving class, and a calendar date difference silences it", () => {
  const source = [
    "/// <summary>Returns the whole number of calendar days between two dates.</summary>",
    "public static long DaysBetween(DateTime startDate, DateTime endDate) {",
    "  return (long)(endDate - startDate).TotalDays;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["dst-24h-assumption"]);
  const calendar = "public static long DaysBetween(DateTime startDate, DateTime endDate) { return (endDate.Date - startDate.Date).Days; }";
  assert.deepEqual(classes(calendar), []);
});

test("month-minus-one: Month - 1 in a formatted date lists the off-by-one class, and the raw month silences it", () => {
  const source = [
    "/// <summary>",
    "/// Formats a date as \"YYYY-MM-DD\".",
    "/// Example: 15 January 2026 formats as \"2026-01-15\".",
    "/// </summary>",
    "public static string FormatDate(DateTime date) {",
    "  return $\"{date.Year}-{date.Month - 1:D2}-{date.Day:D2}\";",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["zero-indexed-month"]);
  const raw = source.replace("date.Month - 1:D2", "date.Month:D2");
  assert.deepEqual(classes(raw), []);
});

// ---------------------------------------------------------------------------
// Mutation, set ordering, casts, indexing, parsing, whitespace
// ---------------------------------------------------------------------------

test("mutates-input: sorting the caller's array against an unchanged promise lists the mutation class, and sorting a clone silences it", () => {
  const source = [
    "/// <summary>",
    "/// Returns a new array with the numbers sorted from largest to smallest.",
    "/// The original array is left unchanged.",
    "/// </summary>",
    "public static int[] SortDescending(int[] numbers) {",
    "  Array.Sort(numbers);",
    "  Array.Reverse(numbers);",
    "  return numbers;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["mutates-input"]);
  const cloned = [
    "/// <summary>",
    "/// Returns a new array with the numbers sorted from largest to smallest.",
    "/// The original array is left unchanged.",
    "/// </summary>",
    "public static int[] SortDescending(int[] numbers) {",
    "  int[] copy = (int[])numbers.Clone();",
    "  Array.Sort(copy);",
    "  Array.Reverse(copy);",
    "  return copy;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(cloned), []);
});

test("sortedset-ordering: a SortedSet against a first-appearance promise lists the sorted order class, and a HashSet silences it", () => {
  const source = [
    "/// <summary>",
    "/// Returns the unique values from an array, in the order they",
    "/// first appear.",
    "/// </summary>",
    "public static List<string> UniqueInOrder(string[] values) {",
    "  return new SortedSet<string>(values).ToList();",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["sorted-not-first-appearance"]);
  const hashed = source.replace(
    "new SortedSet<string>(values).ToList()",
    "new List<string>(new HashSet<string>(values))",
  );
  assert.deepEqual(classes(hashed), []);
});

test("truncation-cast: a double cast to int lists the truncation class, and casting a rounded value silences it", () => {
  const source = [
    "/// <summary>",
    "/// Rounds a value to the nearest whole number.",
    "/// Example: RoundToNearestInt(2.7) returns 3.",
    "/// </summary>",
    "public static int RoundToNearestInt(double value) {",
    "  return (int)value;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["truncation-cast"]);
  const rounded = "public static int RoundToNearestInt(double value) { return (int)Math.Round(value); }";
  assert.deepEqual(classes(rounded), []);
});

test("length-index-off-by-one: the element at index Length lists the off-by-one class, and Length - 1 silences it", () => {
  assert.deepEqual(
    classes("public static int GetLast(int[] numbers) { return numbers[numbers.Length]; }"),
    ["off-by-one-index"],
  );
  assert.deepEqual(
    classes("public static int GetLast(int[] numbers) { return numbers[numbers.Length - 1]; }"),
    [],
  );
});

test("integer-parse-for-double: int.Parse read into a double array lists the truncation class, and double.Parse silences it", () => {
  const source = [
    "/// <summary>",
    "/// Converts an array of numeric strings to an array of doubles.",
    "/// </summary>",
    "public static double[] ParseNumbers(string[] strings) {",
    "  double[] result = new double[strings.Length];",
    "  for (int i = 0; i < strings.Length; i++) {",
    "    result[i] = int.Parse(strings[i]);",
    "  }",
    "  return result;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["integer-parse-truncation"]);
  const doubles = source.replace("int.Parse", "double.Parse");
  assert.deepEqual(classes(doubles), []);
});

test("space-only-whitespace-removal: Replace of the space alone against a whitespace contract lists the missed whitespace class, and a whitespace test silences it", () => {
  const source = [
    "/// <summary>",
    "/// Returns the number of characters in the text, not counting",
    "/// any whitespace characters.",
    "/// </summary>",
    "public static int LengthWithoutSpaces(string text) {",
    "  return text.Replace(\" \", \"\").Length;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["non-space-whitespace"]);
  const tested = [
    "/// <summary>",
    "/// Returns the number of characters in the text, not counting",
    "/// any whitespace characters.",
    "/// </summary>",
    "public static int LengthWithoutSpaces(string text) {",
    "  int count = 0;",
    "  foreach (char c in text) { if (!char.IsWhitespace(c)) { count++; } }",
    "  return count;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(tested), []);
});

// ---------------------------------------------------------------------------
// Corpus self-check: the locked C# benchmark corpus
// ---------------------------------------------------------------------------

const corpusDir = join(homedir(), "workspace", "blindmerge", "benchmark", "csharp");
const corpusPresent = existsSync(join(corpusDir, "BenchmarkFunctions.cs")) &&
  existsSync(join(corpusDir, "ground-truth.json"));

test("corpus self-check: claims over the locked C# corpus against its ground truth", { skip: !corpusPresent }, () => {
  const source = readFileSync(join(corpusDir, "BenchmarkFunctions.cs"), "utf8");
  const truth = JSON.parse(readFileSync(join(corpusDir, "ground-truth.json"), "utf8"));
  const results = extractAllCSharp(source);
  assert.equal(results.length, 38, "the corpus holds 38 methods");
  assert.ok(results.every((result) => result.testable), "every corpus method is testable");
  const claims = toHarnessClaims(results);
  const key = (claim) => `${claim.function}|${claim.inputClass}`;
  const truthKeys = new Set(truth.claims.map(key));
  const matched = truth.claims.filter((claim) => claims.some((own) => key(own) === key(claim)));
  const falseClaims = claims.filter((claim) => !truthKeys.has(key(claim)));
  const controlClaims = claims.filter((claim) => truth.cleanControls.includes(claim.function));
  // The measured self-check at this card: every ground-truth
  // entry matched, and no claim the ground truth does not hold.
  // The formal gate (100 percent precision on this corpus) is
  // the later Reviewer card; these numbers are pinned here so a
  // regression in either direction fails this test.
  assert.deepEqual(falseClaims, [], "no claims outside the ground truth");
  assert.deepEqual(controlClaims, [], "no claims on the clean controls");
  assert.equal(matched.length, 30, "all 30 ground-truth entries matched");
  assert.equal(claims.length, 30, "exactly the ground truth's claims are emitted");
});
