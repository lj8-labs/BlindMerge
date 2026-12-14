// Java extractor tests. Run with: npm test
//
// The Java extractor (src/extractor/extract-java.js) lists a Java
// method's assumptions in the shared assumption shape, read from
// the Java parse tree. These tests pin the entry points
// (screening, parse errors, compilation-unit extraction), one
// fixture per rule family with the guard or contract variant
// that must silence it, and the corpus self-check against the
// locked Java benchmark corpus: the extractor's claims over the
// corpus methods, scored against its 30 ground-truth entries.
// The self-check runs only when the corpus is present in the
// workspace (it is a locked Reviewer artefact, not part of this
// repo); the formal Java gate is a later Reviewer card, and its
// standard is 100 percent precision there.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  extractJavaAssumptions,
  extractAllJava,
} from "../src/extractor/extract-java.js";
import { toHarnessClaims } from "../src/extractor/extract.js";
import { extractJava } from "../src/language/java.js";
import { adapterForFile } from "../src/language/adapter.js";

function classes(source) {
  const result = extractJavaAssumptions(source);
  assert.equal(result.testable, true, `expected a testable result, got ${result.rejectionCode}`);
  return result.assumptions.map((entry) => entry.inputClass);
}

// ---------------------------------------------------------------------------
// Entry points: screen, parse errors, shapes
// ---------------------------------------------------------------------------

test("an impure Java method is turned away with the screen's reason, never a guessed list", () => {
  const result = extractJavaAssumptions(
    "public static long stamp() { return System.currentTimeMillis(); }",
  );
  assert.equal(result.testable, false);
  assert.equal(result.status, "can't test this yet");
  assert.deepEqual(result.assumptions, []);
});

test("a method that does not parse is turned away, never extracted from", () => {
  const result = extractJavaAssumptions("public static int broken( { return 1; }");
  assert.equal(result.testable, false);
  assert.deepEqual(result.assumptions, []);
});

test("extractAllJava reads every method in a compilation unit, in source order", () => {
  const source = [
    "public class Sample {",
    "  public static int first(int year) { return year % 4 == 0 ? 1 : 0; }",
    "  public static int second(int x) { return x; }",
    "}",
  ].join("\n");
  const results = extractAllJava(source);
  assert.deepEqual(results.map((result) => result.functionName), ["first", "second"]);
  assert.deepEqual(
    results[0].assumptions.map((entry) => entry.inputClass),
    ["century-rule"],
  );
  assert.deepEqual(results[1].assumptions, []);
});

test("the language module exposes the extract stage, and no Java adapter is registered yet", () => {
  const viaModule = extractJava("public static boolean leap(int year) { return year % 4 == 0; }");
  assert.equal(viaModule.testable, true);
  assert.equal(viaModule.assumptions[0].inputClass, "century-rule");
  // Registration waits for the values and execute stages to be
  // wired: the harness exists but is not bound as the adapter's
  // execute stage, so .java files stay unclaimed.
  assert.equal(adapterForFile("example.java"), null);
});

test("assumptions carry the shared shape the battery consumes", () => {
  const result = extractJavaAssumptions(
    "public static boolean leap(int year) { return year % 4 == 0; }",
  );
  const [entry] = result.assumptions;
  assert.equal(entry.id, "leap:leap-year-modulo-four-only:century-rule");
  assert.equal(entry.function, "leap");
  assert.equal(entry.ruleId, "leap-year-modulo-four-only");
  assert.equal(entry.caseTemplate.id, entry.id);
  assert.equal(entry.caseTemplate.assumption, entry.assumption);
});

test("the contract is the Javadoc: a contract-driven family fires with it and stays silent without it", () => {
  const body = "public static int[] sortDescending(int[] numbers) { java.util.Arrays.sort(numbers); return numbers; }";
  const withDoc = "/** Returns a new array, sorted. The original array is left unchanged. */\n" + body;
  assert.deepEqual(classes(withDoc), ["mutates-input"]);
  assert.deepEqual(classes(body), []);
});

// ---------------------------------------------------------------------------
// Split constructs
// ---------------------------------------------------------------------------

test("split-constructs: a counted split on a single space lists the two counting classes", () => {
  const source = [
    "/** Counts the words in a piece of text. Empty text has 0 words. */",
    "public static int countWords(String text) { return text.split(\" \").length; }",
  ].join("\n");
  assert.deepEqual(classes(source), ["empty-text", "repeated-spaces"]);
});

test("split-constructs: a fixed part of a space split lists the missing part class, and a length guard silences it", () => {
  const source = [
    "/** Returns a person's initials. Also works for a single first name. */",
    "public static String getInitials(String fullName) {",
    "  String[] parts = fullName.trim().split(\" \");",
    "  return \"\" + parts[0].charAt(0) + parts[1].charAt(0);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["missing-second-part"]);
  const guarded = [
    "public static String getInitials(String fullName) {",
    "  String[] parts = fullName.trim().split(\" \");",
    "  if (parts.length < 2) { return \"\" + parts[0].charAt(0); }",
    "  return \"\" + parts[0].charAt(0) + parts[1].charAt(0);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(guarded), []);
});

test("split-constructs: reading only the first part lists nothing", () => {
  const source = "public static String first(String name) { String[] parts = name.split(\" \"); return parts[0]; }";
  assert.deepEqual(classes(source), []);
});

test("split-constructs: index 1 of a dot split lists the three extension classes", () => {
  const source = "public static String ext(String filename) { return filename.split(\".\")[1]; }";
  assert.deepEqual(classes(source), ["multiple-dots", "no-dot", "dotfile"]);
});

// ---------------------------------------------------------------------------
// indexOf and substring
// ---------------------------------------------------------------------------

test("indexof-substring: the segment after the first dot lists both extension classes", () => {
  const source = [
    "/** Returns a file's extension without the dot. Returns an empty string when the file has no extension. */",
    "public static String getFileExtension(String filename) { return filename.substring(filename.indexOf('.') + 1); }",
  ].join("\n");
  assert.deepEqual(classes(source), ["multiple-dots", "no-extension"]);
});

test("indexof-substring: the segment after an @ lists the missing sign class", () => {
  const source = [
    "/** Returns the domain part of an email address. Returns an empty string when the address contains no \"@\". */",
    "public static String emailDomain(String email) { return email.substring(email.indexOf('@') + 1); }",
  ].join("\n");
  assert.deepEqual(classes(source), ["missing-at-sign"]);
});

test("indexof-substring: a stored lastIndexOf result with a not-found guard lists nothing, and without the guard keeps the missing case", () => {
  const guarded = [
    "public static String ext(String filename) {",
    "  int i = filename.lastIndexOf('.');",
    "  if (i == -1) { return \"\"; }",
    "  return filename.substring(i + 1);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(guarded), []);
  const unguarded = [
    "public static String ext(String filename) {",
    "  int i = filename.lastIndexOf('.');",
    "  return filename.substring(i + 1);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(unguarded), ["no-extension"]);
});

// ---------------------------------------------------------------------------
// Substring surrogate split
// ---------------------------------------------------------------------------

test("substring-surrogate-split: a cut at a caller-supplied length lists the split class, and a code point aware cut silences it", () => {
  const source = [
    "/** Truncates text to at most maxLength characters. */",
    "public static String truncate(String text, int maxLength) {",
    "  if (text.length() <= maxLength) { return text; }",
    "  return text.substring(0, maxLength);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["surrogate-pair-split"]);
  const aware = [
    "public static String truncate(String text, int maxLength) {",
    "  if (text.length() <= maxLength) { return text; }",
    "  int end = text.offsetByCodePoints(0, maxLength);",
    "  return text.substring(0, end);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(aware), []);
});

// ---------------------------------------------------------------------------
// Character class scope
// ---------------------------------------------------------------------------

test("character-class-scope: Character.isDigit against an ASCII contract lists the wider digit class", () => {
  const source = [
    "/** Returns true when every character is an ASCII digit (0 to 9). */",
    "public static boolean isAllDigits(String text) {",
    "  for (int i = 0; i < text.length(); i++) {",
    "    if (!Character.isDigit(text.charAt(i))) { return false; }",
    "  }",
    "  return true;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["non-ascii-digits"]);
  const ranged = [
    "public static boolean isAllDigits(String text) {",
    "  for (int i = 0; i < text.length(); i++) {",
    "    char c = text.charAt(i);",
    "    if (c < '0' || c > '9') { return false; }",
    "  }",
    "  return true;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(ranged), []);
  const noContract = source.replace("an ASCII digit (0 to 9)", "a digit");
  assert.deepEqual(classes(noContract), []);
});

// ---------------------------------------------------------------------------
// Leap year
// ---------------------------------------------------------------------------

test("leap-year-modulo-four-only: % 4 == 0 alone lists the century class, and the full rule silences it", () => {
  assert.deepEqual(
    classes("public static boolean isLeapYear(int year) { return year % 4 == 0; }"),
    ["century-rule"],
  );
  assert.deepEqual(
    classes("public static boolean isLeapYear(int year) { return year % 4 == 0 && (year % 100 != 0 || year % 400 == 0); }"),
    [],
  );
});

// ---------------------------------------------------------------------------
// Division and integer overflow
// ---------------------------------------------------------------------------

test("division: division by a parameter array's length lists the empty class, and a length guard silences it", () => {
  const source = [
    "public static long averageLongs(int[] numbers) {",
    "  long total = 0;",
    "  for (int n : numbers) { total += n; }",
    "  return total / numbers.length;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["empty-array"]);
  const guarded = [
    "public static long averageLongs(int[] numbers) {",
    "  if (numbers.length == 0) { return 0; }",
    "  long total = 0;",
    "  for (int n : numbers) { total += n; }",
    "  return total / numbers.length;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(guarded), []);
});

test("integer-overflow: an int sum accumulated in a loop lists the overflow class beside the division class", () => {
  const source = [
    "/** Returns the average of a list of integers. Returns 0 for an empty list. */",
    "public static int averageInts(int[] numbers) {",
    "  int total = 0;",
    "  for (int n : numbers) { total += n; }",
    "  return total / numbers.length;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["empty-array", "sum-overflow"]);
  const longSum = [
    "public static long sumArray(int[] numbers) {",
    "  long total = 0;",
    "  for (int n : numbers) { total += n; }",
    "  return total;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(longSum), []);
});

test("integer-overflow: an int product accumulated in a loop lists the overflow class, and a long accumulator silences it", () => {
  const source = "public static int factorialInt(int n) { int result = 1; for (int i = 2; i <= n; i++) { result *= i; } return result; }";
  assert.deepEqual(classes(source), ["int-overflow"]);
  const exact = "public static long factorialExact(int n) { long result = 1; for (int i = 2; i <= n; i++) { result *= i; } return result; }";
  assert.deepEqual(classes(exact), []);
});

// ---------------------------------------------------------------------------
// Modulo sign and the zero-seeded maximum
// ---------------------------------------------------------------------------

test("modulo-sign: % 2 == 1 lists the negative class, and % 2 == 0 stays silent", () => {
  assert.deepEqual(
    classes("public static boolean isOdd(int n) { return n % 2 == 1; }"),
    ["negative-modulo"],
  );
  assert.deepEqual(
    classes("public static boolean isEven(int n) { return n % 2 == 0; }"),
    [],
  );
});

test("zero-seeded-max: a maximum seeded with 0 lists the all-negative class, and seeding from the first element silences it", () => {
  const source = [
    "public static int findMax(int[] numbers) {",
    "  int max = 0;",
    "  for (int n : numbers) { if (n > max) { max = n; } }",
    "  return max;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["all-negative-input"]);
  const seeded = [
    "public static int findMax(int[] numbers) {",
    "  int max = numbers[0];",
    "  for (int n : numbers) { if (n > max) { max = n; } }",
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
    "public static double median(int[] numbers) {",
    "  int mid = numbers.length / 2;",
    "  return numbers[mid];",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["unsorted-input", "even-length"]);
  const sorted = [
    "public static double median(int[] numbers) {",
    "  java.util.Arrays.sort(numbers);",
    "  int mid = numbers.length / 2;",
    "  return numbers[mid];",
    "}",
  ].join("\n");
  assert.deepEqual(classes(sorted), []);
});

test("integer-division: integer arithmetic returning a double lists the cut fraction class, and a double literal silences it", () => {
  assert.deepEqual(
    classes("public static double celsiusToFahrenheit(int celsius) { return celsius * 9 / 5 + 32; }"),
    ["integer-division"],
  );
  assert.deepEqual(
    classes("public static double celsiusToFahrenheit(int celsius) { return celsius * 9.0 / 5 + 32; }"),
    [],
  );
});

test("division-before-multiplication: part / total * 100 lists the early division class, and scaling first silences it", () => {
  assert.deepEqual(
    classes("public static int percentOf(int part, int total) { return part / total * 100; }"),
    ["division-before-multiplication"],
  );
  assert.deepEqual(
    classes("public static int percentOf(int part, int total) { return part * 100 / total; }"),
    [],
  );
});

test("math-round-scaling: Math.round over a value scaled by 100 lists the halfway class, and another rounding shape silences it", () => {
  assert.deepEqual(
    classes("public static double roundPrice(double amount) { return Math.round(amount * 100) / 100.0; }"),
    ["floating-point-halfway"],
  );
  assert.deepEqual(
    classes("public static double roundPrice(double amount) { return Math.floor(amount * 100 + 0.5) / 100.0; }"),
    [],
  );
});

// ---------------------------------------------------------------------------
// Bounded divisor loop
// ---------------------------------------------------------------------------

test("bounded-divisor-loop: a divisor loop bounded by a constant lists the incomplete check class, and a square bound silences it", () => {
  const source = [
    "public static boolean isPrime(int n) {",
    "  for (int i = 2; i <= 3; i++) {",
    "    if (n % i == 0) { return n == i; }",
    "  }",
    "  return true;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["incomplete-divisor-check"]);
  const squared = [
    "public static boolean isPrime(int n) {",
    "  for (int i = 2; i * i <= n; i++) {",
    "    if (n % i == 0) { return false; }",
    "  }",
    "  return true;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(squared), []);
});

// ---------------------------------------------------------------------------
// Dates: age, Calendar month steps, day counts, month numbering
// ---------------------------------------------------------------------------

test("year-difference-age: a difference of years alone lists the birthday class, and a month comparison silences it", () => {
  const source = [
    "/** Returns a person's age in whole years on the given date. */",
    "public static int calculateAge(java.time.LocalDate dateOfBirth, java.time.LocalDate today) {",
    "  return today.getYear() - dateOfBirth.getYear();",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["birthday-boundary"]);
  const adjusted = [
    "public static int calculateAge(java.time.LocalDate dateOfBirth, java.time.LocalDate today) {",
    "  int age = today.getYear() - dateOfBirth.getYear();",
    "  if (today.getMonthValue() < dateOfBirth.getMonthValue()) { age--; }",
    "  return age;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(adjusted), []);
});

test("calendar-month-add: setting the month to the current month + 1 lists the overflow class, and Calendar.add silences it", () => {
  const source = [
    "/** Returns a new Calendar one calendar month after the given date, clamped to the end of the target month. */",
    "public static java.util.Calendar addOneMonth(java.util.Calendar date) {",
    "  java.util.Calendar result = (java.util.Calendar) date.clone();",
    "  result.set(java.util.Calendar.MONTH, result.get(java.util.Calendar.MONTH) + 1);",
    "  return result;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["month-end-overflow"]);
  const added = [
    "public static java.util.Calendar addOneMonth(java.util.Calendar date) {",
    "  java.util.Calendar result = (java.util.Calendar) date.clone();",
    "  result.add(java.util.Calendar.MONTH, 1);",
    "  return result;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(added), []);
});

test("millis-per-day-division: a millisecond distance over a fixed day lists the daylight-saving class, and a calendar day count silences it", () => {
  const source = [
    "/** Returns the whole number of calendar days between two dates. */",
    "public static long daysBetween(java.util.Date startDate, java.util.Date endDate) {",
    "  long msPerDay = 1000L * 60 * 60 * 24;",
    "  return (endDate.getTime() - startDate.getTime()) / msPerDay;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["dst-24h-assumption"]);
  const calendar = "public static long daysBetween(java.time.LocalDate start, java.time.LocalDate end) { return java.time.temporal.ChronoUnit.DAYS.between(start, end); }";
  assert.deepEqual(classes(calendar), []);
});

test("calendar-month-zero-indexed: a raw Calendar.MONTH read lists the off-by-one class, and a + 1 adjustment silences it", () => {
  const source = [
    "/** Formats a Calendar date as \"YYYY-MM-DD\". */",
    "public static String formatDate(java.util.Calendar date) {",
    "  int year = date.get(java.util.Calendar.YEAR);",
    "  int month = date.get(java.util.Calendar.MONTH);",
    "  int day = date.get(java.util.Calendar.DAY_OF_MONTH);",
    "  return String.format(\"%d-%02d-%02d\", year, month, day);",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["zero-indexed-month"]);
  const adjusted = source.replace(
    "int month = date.get(java.util.Calendar.MONTH);",
    "int month = date.get(java.util.Calendar.MONTH) + 1;",
  );
  assert.deepEqual(classes(adjusted), []);
});

// ---------------------------------------------------------------------------
// Mutation, set ordering, string equality, indexing, parsing,
// whitespace
// ---------------------------------------------------------------------------

test("mutates-input: sorting the caller's array against an unchanged promise lists the mutation class, and sorting a clone silences it", () => {
  const source = [
    "/** Returns a new array sorted from largest to smallest. The original array is left unchanged. */",
    "public static int[] sortDescending(int[] numbers) {",
    "  java.util.Arrays.sort(numbers);",
    "  return numbers;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["mutates-input"]);
  const cloned = [
    "/** Returns a new array sorted from largest to smallest. The original array is left unchanged. */",
    "public static int[] sortDescending(int[] numbers) {",
    "  int[] copy = numbers.clone();",
    "  java.util.Arrays.sort(copy);",
    "  return copy;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(cloned), []);
});

test("treeset-ordering: a TreeSet against a first-appearance promise lists the sorted order class, and a LinkedHashSet silences it", () => {
  const source = [
    "/** Returns the unique values from an array, in the order they first appear. */",
    "public static java.util.List<String> uniqueInOrder(String[] values) {",
    "  return new java.util.ArrayList<>(new java.util.TreeSet<>(java.util.Arrays.asList(values)));",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["sorted-not-first-appearance"]);
  const linked = source.replace("TreeSet", "LinkedHashSet");
  assert.deepEqual(classes(linked), []);
});

test("string-reference-equality: == on two strings lists the reference class, and equals silences it; an int comparison stays silent", () => {
  const source = [
    "/** Returns the index of target in the array, or -1 when it is not present. Strings are compared by their text. */",
    "public static int indexOfString(String[] values, String target) {",
    "  for (int i = 0; i < values.length; i++) {",
    "    if (values[i] == target) { return i; }",
    "  }",
    "  return -1;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["reference-equality"]);
  const equals = source.replace("values[i] == target", "values[i].equals(target)");
  assert.deepEqual(classes(equals), []);
  const ints = [
    "public static int linearSearch(int[] numbers, int target) {",
    "  for (int i = 0; i < numbers.length; i++) {",
    "    if (numbers[i] == target) { return i; }",
    "  }",
    "  return -1;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(ints), []);
});

test("length-index-off-by-one: the element at index length lists the off-by-one class, and length - 1 silences it", () => {
  assert.deepEqual(
    classes("public static int getLast(int[] numbers) { return numbers[numbers.length]; }"),
    ["off-by-one-index"],
  );
  assert.deepEqual(
    classes("public static int getLast(int[] numbers) { return numbers[numbers.length - 1]; }"),
    [],
  );
});

test("integer-parse-for-double: Integer.parseInt read into a double array lists the truncation class, and Double.parseDouble silences it", () => {
  const source = [
    "/** Converts an array of numeric strings to an array of doubles. */",
    "public static double[] parseNumbers(String[] strings) {",
    "  double[] result = new double[strings.length];",
    "  for (int i = 0; i < strings.length; i++) {",
    "    result[i] = Integer.parseInt(strings[i]);",
    "  }",
    "  return result;",
    "}",
  ].join("\n");
  assert.deepEqual(classes(source), ["integer-parse-truncation"]);
  const doubles = source.replace("Integer.parseInt", "Double.parseDouble");
  assert.deepEqual(classes(doubles), []);
});

test("space-only-whitespace-removal: replace of the space alone against a whitespace contract lists the missed whitespace class, and a whitespace pattern silences it", () => {
  const source = [
    "/** Returns the number of characters in the text, not counting any whitespace characters. */",
    "public static int lengthWithoutSpaces(String text) { return text.replace(\" \", \"\").length(); }",
  ].join("\n");
  assert.deepEqual(classes(source), ["non-space-whitespace"]);
  const pattern = "public static int lengthWithoutSpaces(String text) { return text.replaceAll(\"\\\\s\", \"\").length(); }";
  assert.deepEqual(classes(pattern), []);
});

// ---------------------------------------------------------------------------
// Corpus self-check: the locked Java benchmark corpus
// ---------------------------------------------------------------------------

const corpusDir = join(homedir(), "workspace", "blindmerge", "benchmark", "java");
const corpusPresent = existsSync(join(corpusDir, "BenchmarkFunctions.java")) &&
  existsSync(join(corpusDir, "ground-truth.json"));

test("corpus self-check: claims over the locked Java corpus against its ground truth", { skip: !corpusPresent }, () => {
  const source = readFileSync(join(corpusDir, "BenchmarkFunctions.java"), "utf8");
  const truth = JSON.parse(readFileSync(join(corpusDir, "ground-truth.json"), "utf8"));
  const results = extractAllJava(source);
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
