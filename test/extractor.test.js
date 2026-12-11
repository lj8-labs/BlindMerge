// Extractor tests. Run with: npm test
//
// Every behaviour in the done criteria has a test here: plain-
// language assumptions tied to their construct, full determinism,
// out-of-scope functions getting an explicit "can't test this yet",
// no model anywhere in the path (the module's imports are audited),
// battery-ready entry shape, guard awareness (the same construct with
// a guard that neutralises it produces no entry), dead code and
// literal text never being read as constructs, and the precision
// self-check figures against small in-repo fixtures shaped like the
// locked benchmark families. The locked benchmark itself is not
// in this repo; the precision harness scores the real gate
// from the output of tools/score-extractor.js.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { extractAssumptions, extractAll, toHarnessClaims } from "../src/extractor/extract.js";
import { runCases } from "../src/runner/sandbox.js";

const classes = (result) => result.assumptions.map((a) => a.inputClass);

test("a division by a length with no guard lists the empty-list assumption", () => {
  const result = extractAssumptions(`/**
 * Returns the average of a list of numbers.
 * Returns 0 for an empty list.
 */
function average(numbers) {
  const total = numbers.reduce((sum, n) => sum + n, 0);
  return total / numbers.length;
}`);
  assert.equal(result.testable, true);
  assert.equal(result.functionName, "average");
  assert.deepEqual(classes(result), ["empty-array", "sum-overflow"]);
  const entry = result.assumptions[0];
  assert.match(entry.assumption, /never empty/);
  assert.equal(entry.construct, "division by numbers.length");
  assert.equal(entry.breakingInput, "An empty list");
  assert.equal(entry.function, "average");
});

test("each entry is in the shape the battery and the runner consume", () => {
  const result = extractAssumptions(
    "function hasValue(values, target) { return values.indexOf(target) !== -1; }",
  );
  assert.equal(result.assumptions.length, 1);
  const entry = result.assumptions[0];
  assert.equal(typeof entry.id, "string");
  assert.equal(entry.caseTemplate.id, entry.id);
  assert.equal(entry.caseTemplate.assumption, entry.assumption);
  // The template plus args is a runner case, unchanged in shape.
  return runCases(
    "function hasValue(values, target) { return values.indexOf(target) !== -1; }",
    [{ ...entry.caseTemplate, args: [[NaN, 1], NaN], expected: true }],
  ).then((run) => {
    assert.equal(run.rows[0].status, "broke");
    assert.equal(run.rows[0].caseId, entry.id);
  });
});

test("extraction is deterministic: repeated runs are identical", () => {
  const source = `/**
 * Counts the words in a piece of text.
 * Empty text has 0 words.
 */
function countWords(text) {
  return text.split(" ").length;
}`;
  const first = JSON.stringify(extractAssumptions(source));
  for (let k = 0; k < 5; k += 1) {
    assert.equal(JSON.stringify(extractAssumptions(source)), first);
  }
  assert.deepEqual(classes(extractAssumptions(source)), [
    "empty-text", "repeated-spaces", "leading-trailing-spaces", "non-space-whitespace",
  ]);
});

test("extractAll keeps source order and is deterministic as a whole", () => {
  const source = `
function isOdd(n) { return n % 2 === 1; }
function hasValue(values, target) { return values.indexOf(target) !== -1; }
`;
  const first = JSON.stringify(extractAll(source));
  assert.equal(JSON.stringify(extractAll(source)), first);
  assert.deepEqual(extractAll(source).map((r) => r.functionName), ["isOdd", "hasValue"]);
});

test("out-of-scope functions get an explicit can't test this yet, never a guessed list", () => {
  const impure = extractAssumptions("function stamp() { return Date.now(); }");
  assert.equal(impure.testable, false);
  assert.equal(impure.status, "can't test this yet");
  assert.match(impure.rejectionReason, /current time/);
  assert.deepEqual(impure.assumptions, []);

  const unsupported = extractAssumptions("const value = 42;");
  assert.equal(unsupported.testable, false);
  assert.equal(unsupported.status, "can't test this yet");
  assert.deepEqual(unsupported.assumptions, []);

  const usesRandom = extractAssumptions("function pick(list) { return list[Math.floor(Math.random() * list.length)]; }");
  assert.equal(usesRandom.testable, false);
  assert.equal(usesRandom.status, "can't test this yet");
});

test("the extractor module imports nothing beyond the purity screen and the shared parser", () => {
  const text = readFileSync(new URL("../src/extractor/extract.js", import.meta.url), "utf8");
  const imports = [...text.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["../runner/purity.js", "../parser/parse.js"]);
  assert.ok(!/fetch|XMLHttpRequest|https?:\/\//.test(text.replace(/\/\/.*/g, "")));
});

test("guarded constructs produce no entries", () => {
  const cases = [
    // Ternary zero guard on a division.
    `/** Returns a divided by b, or null when b is 0. */
     function ratioOrNull(a, b) { return b === 0 ? null : a / b; }`,
    // Guard clause before a division.
    `/** Returns 1 / n, or null when n is 0. */
     function reciprocalOrNull(n) { if (n === 0) return null; return 1 / n; }`,
    // Length guard before dividing by the length.
    `/** Returns the mean of a list of numbers, or null for an empty list. */
     function meanOrNull(numbers) { if (numbers.length === 0) return null; let total = 0; for (const n of numbers) total += n; return total / numbers.length; }`,
    // Optional chaining on a deep read.
    `/** Returns the postcode from a user record, or "" when it is missing. */
     function postcodeOrEmpty(user) { return user?.address?.postcode ?? ""; }`,
    // Explicit null checks before a deep read.
    `/** Returns the city from a user record, or "Unknown" when missing. */
     function cityOrUnknown(user) { if (user === null || user === undefined) return "Unknown"; if (user.address === null || user.address === undefined) return "Unknown"; return user.address.city; }`,
    // Numeric comparator on a copy.
    `/** Returns the smallest number in the list. The original array is left unchanged. */
     function smallestCopy(numbers) { if (numbers.length === 0) return undefined; const sorted = [...numbers].sort((a, b) => a - b); return sorted[0]; }`,
    // Set-based dedupe.
    `/** Returns the unique values from an array, in the order they first appear. */
     function uniquePreservingTypes(values) { return [...new Set(values)]; }`,
    // includes, not indexOf.
    `/** Checks whether a value is present in an array, including NaN. */
     function hasValueSafe(values, target) { return values.includes(target); }`,
    // Explicit radix parse.
    `/** Parses a leading base-10 integer from text. Returns 0 when the text does not start with an integer. */
     function countOrZero(text) { const n = parseInt(text, 10); return Number.isNaN(n) ? 0 : n; }`,
    // Both clamps present.
    `/** Clamps value into the range [min, max]. */
     function clampValue(value, min, max) { return Math.min(Math.max(value, min), max); }`,
    // Bounds-checked indexing.
    `/** Returns the second item of a list, or null when the list has fewer than two items. */
     function secondOrNull(items) { return items.length > 1 ? items[1] : null; }`,
  ];
  for (const source of cases) {
    const result = extractAssumptions(source);
    assert.equal(result.testable, true, source);
    assert.deepEqual(result.assumptions, [], source);
  }
});

test("dead code and literal text are never read as constructs", () => {
  const dead = extractAssumptions(`/**
 * Returns a short summary like "3 items".
 */
function summaryWithDeadCode(items, total, count, user) {
  return items.length + " items";
  const ratio = total / count;
  const ninth = items[9].name;
  const city = user.address.city;
  return ratio + ninth + city;
}`);
  assert.deepEqual(dead.assumptions, []);

  const exhaustive = extractAssumptions(`/**
 * Returns "absent" for null or undefined, "present" for any other value.
 */
function presenceLabel(value) {
  if (value === null || value === undefined) return "absent";
  if (value !== null && value !== undefined) return "present";
  return value.missing.deep;
}`);
  assert.deepEqual(exhaustive.assumptions, []);

  const literal = extractAssumptions(`/**
 * Returns the length of a fixed example string used in the docs.
 */
function exampleTextLength() {
  const example = "user.address.city and total / count and items[99]";
  return example.length;
}`);
  assert.deepEqual(literal.assumptions, []);

  const commented = extractAssumptions(`/**
 * Returns part as a percentage of total, or 0 when total is 0.
 */
function percentOrZero(part, total) {
  // Previous version: return part / total * 100;
  if (total === 0) return 0;
  return (part / total) * 100;
}`);
  assert.deepEqual(commented.assumptions, []);
});

test("unguarded controls are found", () => {
  const ratio = extractAssumptions(`/**
 * Returns a divided by b, or null when b is 0.
 */
function unsafeRatio(a, b) { return a / b; }`);
  assert.deepEqual(classes(ratio), ["zero-divisor"]);

  const postcode = extractAssumptions(`/**
 * Returns the postcode from a user record, or undefined when the user has no address on file.
 */
function readPostcode(user) { return user.address.postcode; }`);
  assert.deepEqual(classes(postcode), ["missing-address"]);

  const clamp = extractAssumptions(`/**
 * Clamps a value into the range 0 to 100.
 */
function clampPercent(value) { return Math.min(value, 100); }`);
  assert.deepEqual(classes(clamp), ["negative-value"]);
});

test("construct families: benchmark-shaped fixtures", () => {
  const fixtures = [
    [`/** Returns a person's initials from their name. */
      function getInitials(fullName) { const parts = fullName.trim().split(" "); return (parts[0][0] + parts[1][0]).toUpperCase(); }`,
     ["missing-second-part", "repeated-space-empty-part"]],
    [`/** Returns the largest number in the array. */
      function findMax(numbers) { const sorted = [...numbers].sort(); return sorted[sorted.length - 1]; }`,
     ["lexicographic-sort"]],
    [`/** Returns true if the given year is a leap year. */
      function isLeapYear(year) { return year % 4 === 0; }`,
     ["century-rule"]],
    [`/** Returns the city from a user record. Returns undefined if the user has no address on file. */
      function getCity(user) { return user.address.city; }`,
     ["missing-address"]],
    [`/** Returns the unique values from an array, in the order they first appear. */
      function uniqueValues(values) { const seen = {}; for (const value of values) { seen[value] = true; } return Object.keys(seen); }`,
     ["type-coercion", "integer-key-reordering"]],
    [`/** Converts an array of numeric strings to an array of numbers. */
      function convertToNumbers(strings) { return strings.map(parseInt); }`,
     ["map-radix", "parseint-truncation"]],
    [`/** Formats a Date as "YYYY-MM-DD". */
      function formatDate(date) { const year = date.getFullYear(); const month = date.getMonth(); const day = date.getDate(); const mm = String(month).padStart(2, "0"); const dd = String(day).padStart(2, "0"); return \`\${year}-\${mm}-\${dd}\`; }`,
     ["zero-indexed-month", "year-not-padded"]],
    [`/** Returns a person's age in whole years on the given date. */
      function calculateAge(dateOfBirth, today) { return today.getFullYear() - dateOfBirth.getFullYear(); }`,
     ["birthday-boundary"]],
    [`/** Deep-clones an object, preserving all values. */
      function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }`,
     ["date-to-string", "undefined-keys-dropped", "nan-infinity-to-null"]],
    [`/** Truncates text to at most maxLength characters. */
      function truncate(text, maxLength) { if (text.length <= maxLength) { return text; } return text.slice(0, maxLength); }`,
     ["surrogate-pair-split"]],
    [`/** Returns the median of a list of numbers. */
      function median(numbers) { const mid = Math.floor(numbers.length / 2); return numbers[mid]; }`,
     ["unsorted-input", "even-length"]],
    [`/** Returns a file's extension without the dot. Returns an empty string when the file has no extension. */
      function getFileExtension(filename) { return filename.split(".")[1]; }`,
     ["multiple-dots", "no-dot", "dotfile"]],
    [`/** Returns a new array with the numbers sorted from largest to smallest. The original array is left unchanged. */
      function sortDescending(numbers) { return numbers.sort((a, b) => b - a); }`,
     ["mutates-input"]],
    [`/** Rounds an amount to two decimal places (nearest penny). */
      function roundPrice(amount) { return Math.round(amount * 100) / 100; }`,
     ["floating-point-halfway"]],
    [`/** Returns the whole number of calendar days between two dates. */
      function daysBetween(startDate, endDate) { const msPerDay = 1000 * 60 * 60 * 24; return Math.floor((endDate - startDate) / msPerDay); }`,
     ["dst-24h-assumption"]],
  ];
  for (const [source, expected] of fixtures) {
    assert.deepEqual(classes(extractAssumptions(source)), expected, source.slice(0, 80));
  }
});

test("clean everyday functions list no assumptions", () => {
  const clean = [
    "function add(a, b) { return a + b; }",
    `/** Returns the sum of a list of numbers. An empty list sums to 0. */
     function sumNumbers(numbers) { return numbers.reduce((sum, n) => sum + n, 0); }`,
    `/** Returns the first item of a list, or undefined for an empty list. */
     function getFirstItem(items) { return items.length === 0 ? undefined : items[0]; }`,
    `/** Divides a by b. Returns null when b is 0. */
     function safeDivide(a, b) { if (b === 0) return null; return a / b; }`,
  ];
  for (const source of clean) {
    assert.deepEqual(extractAssumptions(source).assumptions, [], source);
  }
});

test("harness claims flatten testable results only", () => {
  const results = extractAll(`
function isOdd(n) { return n % 2 === 1; }
function stamp() { return Date.now(); }
`);
  assert.deepEqual(toHarnessClaims(results), [
    { function: "isOdd", inputClass: "negative-modulo" },
  ]);
});

test("a zero or length check that does not control the division is not a guard", () => {
  // The check is present but never exits or branches around the
  // division, so the zero/empty case still divides.
  const noExit = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b) { if (b === 0) { a = a + 1; } return a / b; }`);
  assert.deepEqual(classes(noExit), ["zero-divisor"]);
  // The guard clause sits after the division it claims to guard.
  const after = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b) { const r = a / b; if (b === 0) return null; return r; }`);
  assert.deepEqual(classes(after), ["zero-divisor"]);
  // An unrelated comparison stored in a variable is not a guard.
  const assigned = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b) { const positive = b > 0; return a / b; }`);
  assert.deepEqual(classes(assigned), ["zero-divisor"]);
  // A length check after a division by that length is not a guard.
  const lengthAfter = extractAssumptions(`/** Returns the average of a list, or 0 for an empty list. */
function f(numbers) { const total = numbers.reduce((s, n) => s + n, 0); const avg = total / numbers.length; if (numbers.length === 0) return 0; return avg; }`);
  assert.deepEqual(classes(lengthAfter), ["empty-array", "sum-overflow"]);
  // Controlling guards still silence the claim: division inside the
  // safe branch of an if, and behind a short-circuit chain.
  const inBranch = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b) { if (b !== 0) { return a / b; } return null; }`);
  assert.deepEqual(inBranch.assumptions, []);
  const chained = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b) { return b !== 0 && a / b; }`);
  assert.deepEqual(chained.assumptions, []);
});

test("a guard clause with safe polarity, a nested exit, or a construct past the guarded expression still lists", () => {
  // The polarity dual of a guard clause guards nothing: falling
  // past `if (b !== 0) return 0;` means b is zero.
  const dual = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b) { if (b !== 0) return 0; return a / b; }`);
  assert.deepEqual(classes(dual), ["zero-divisor"]);
  const lengthDual = extractAssumptions(`/** Returns the average of a list, or 0 for an empty list. */
function f(xs) { if (xs.length > 0) return 0; const total = xs.reduce((s, n) => s + n, 0); return total / xs.length; }`);
  assert.deepEqual(classes(lengthDual), ["empty-array", "sum-overflow"]);
  // A return nested in an inner if is not an unconditional exit.
  const nested = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b, flag) { if (b === 0) { if (flag) return null; } return a / b; }`);
  assert.deepEqual(classes(nested), ["zero-divisor"]);
  // A condition that is a ternary containing the atom is not the
  // atom, so its branch earns no in-branch credit.
  const ternaryCond = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b, x, y) { if (b !== 0 ? x : y) { return a / b; } return null; }`);
  assert.deepEqual(classes(ternaryCond), ["zero-divisor"]);
  // A division passed as a separate argument after an && chain is
  // evaluated unconditionally, not as the chain's right-hand side.
  const separateArg = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b, ready) { return report(b !== 0 && ready, a / b); }`);
  assert.deepEqual(classes(separateArg), ["zero-divisor"]);
  // A comma declarator after a ternary is not inside its else
  // branch.
  const declarator = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b) { const x = b === 0 ? 1 : 2, y = a / b; return y; }`);
  assert.deepEqual(classes(declarator), ["zero-divisor"]);
  // True guard clauses stay silent.
  const clause = extractAssumptions(`/** Returns a divided by b, or null when b is 0. */
function f(a, b) { if (b === 0) { return null; } return a / b; }`);
  assert.deepEqual(clause.assumptions, []);
});

test("partial optional chaining still lists the unguarded link", () => {
  const partial = extractAssumptions("function f(user) { return user?.address.postcode; }");
  assert.deepEqual(classes(partial), ["missing-address"]);
  assert.match(partial.assumptions[0].assumption, /user\.address is always present/);
  const tail = extractAssumptions("function f(user) { return user.address?.postcode; }");
  assert.deepEqual(classes(tail), ["missing-address"]);
  assert.match(tail.assumptions[0].assumption, /user is always present/);
});

test("a lower-clamp-only shape lists the above-range assumption", () => {
  const result = extractAssumptions(`/** Clamps a value into the range 0 to 100. */
function clampLow(v) { return Math.max(v, 0); }`);
  assert.deepEqual(classes(result), ["above-range-value"]);
});

test("statement- and pattern-shaped families: benchmark-shaped fixtures", () => {
  const fixtures = [
    [`/** Returns the most frequent value in the list, with its original type preserved. When two values tie, the one that appeared first in the list wins. */
      function mostFrequent(values) { const counts = {}; for (const value of values) { counts[value] = (counts[value] || 0) + 1; } let best = null; let bestCount = 0; for (const [key, count] of Object.entries(counts)) { if (count > bestCount) { best = key; bestCount = count; } } return best; }`,
     ["return-type-coerced-to-string", "tie-broken-by-key-order"]],
    [`/** Returns the index of target in the list, or -1 when it is absent. Works on any list of numbers, sorted or not. */
      function binarySearch(values, target) { let lo = 0; let hi = values.length - 1; while (lo <= hi) { const mid = Math.floor((lo + hi) / 2); if (values[mid] === target) return mid; if (values[mid] < target) lo = mid + 1; else hi = mid - 1; } return -1; }`,
     ["assumes-sorted-input"]],
    [`/** Merges user settings over the defaults. Nested settings objects are merged key by key, so overriding one nested key keeps the other nested defaults. */
      function mergeSettings(defaults, overrides) { return { ...defaults, ...overrides }; }`,
     ["shallow-nested-replacement"]],
    [`/** Returns the integers from start to end, including both end points. */
      function generateRange(start, end) { const result = []; for (let n = start; n < end; n++) { result.push(n); } return result; }`,
     ["end-excluded"]],
    [`/** Pairs up two arrays element by element. Pairing stops at the end of the shorter array. */
      function zipArrays(a, b) { return a.map((value, index) => [value, b[index]]); }`,
     ["unequal-length"]],
    [`/** Finds a user by email address. Email matching is case-insensitive. */
      function findUserByEmail(users, email) { return users.find((user) => user.email === email); }`,
     ["case-sensitive-email"]],
    [`/** Converts text to Title Case: the first letter of each word in uppercase and the rest of each word in lowercase. */
      function titleCase(text) { return text.split(" ").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" "); }`,
     ["rest-of-word-not-lowercased"]],
    [`/** Returns true when n is a prime number. 0, 1 and negative numbers are not prime. */
      function isPrime(n) { for (let i = 2; i < n; i++) { if (n % i === 0) return false; } return true; }`,
     ["small-and-negative-inputs"]],
    [`/** Formats a 24-hour time as 12-hour with AM/PM and zero-padded minutes. */
      function formatTime12h(hours, minutes) { const suffix = hours < 12 ? "AM" : "PM"; const h12 = hours % 12; return h12 + ":" + minutes + " " + suffix; }`,
     ["midnight-noon-zero-hour", "minutes-not-padded"]],
    [`/** Formats a length of time in seconds as "HH:MM:SS". Hours are the total number of whole hours and may exceed 24. */
      function formatDuration(totalSeconds) { const hours = Math.floor(totalSeconds / 3600) % 24; return String(hours); }`,
     ["hours-wrap-at-24"]],
  ];
  for (const [source, expected] of fixtures) {
    assert.deepEqual(classes(extractAssumptions(source)), expected, source.slice(0, 80));
  }
});

test("a sum built with += and a rounding contract lists the unrounded assumption", () => {
  const result = extractAssumptions(`/** Returns the total price, rounded to two decimal places. */
function total(items) { let sum = 0; for (const item of items) sum += item; return sum; }`);
  assert.deepEqual(classes(result), ["unrounded-float-total"]);
});

test("a divisor that merely starts with a read constant is not that constant", () => {
  // The tree reads the operand itself: hours % 120 is not a % 12
  // read, so the 12-hour family does not fire on it.
  const result = extractAssumptions(
    "function shiftLength(hours) { return hours % 120; }",
  );
  assert.deepEqual(result.assumptions, []);
});

test("extractAll finds single-parameter bound arrows", () => {
  const results = extractAll(`const isOdd = n => n % 2 === 1;
function isEven(n) { return n % 2 === 0; }`);
  assert.deepEqual(results.map((r) => r.functionName), ["isOdd", "isEven"]);
  assert.deepEqual(classes(results[0]), ["negative-modulo"]);
});

test("bound and arrow sources extract too", () => {
  const bound = extractAssumptions("const shout = (word) => word.split(' ')[1][0];");
  assert.equal(bound.functionName, "shout");
  assert.deepEqual(classes(bound), ["missing-second-part", "repeated-space-empty-part"]);
});
