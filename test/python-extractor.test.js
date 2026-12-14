// Python extractor tests. Run with: npm test
//
// The Python extractor (src/extractor/extract-python.js) lists a
// Python function's assumptions in the shared assumption shape,
// read from the Python parse tree. These tests pin the entry
// points (screening, parse errors, module extraction), one
// fixture per rule family with the guard or contract variant
// that must silence it, and the corpus self-check against the
// locked Python benchmark corpus: the extractor's claims over
// the corpus functions, scored against its 38 ground-truth
// entries. The self-check runs only when the corpus is present
// in the workspace (it is a locked Reviewer artefact, not part
// of this repo); the formal Python gate is a later Reviewer
// card, and its standard is 100 percent precision there.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  extractPythonAssumptions,
  extractAllPython,
} from "../src/extractor/extract-python.js";
import { toHarnessClaims } from "../src/extractor/extract.js";
import { extractPython, pythonAdapter } from "../src/language/python.js";
import { adapterForFile } from "../src/language/adapter.js";

function classes(source) {
  const result = extractPythonAssumptions(source);
  assert.equal(result.testable, true, `expected a testable result, got ${result.rejectionCode}`);
  return result.assumptions.map((entry) => entry.inputClass);
}

// ---------------------------------------------------------------------------
// Entry points: screen, parse errors, shapes
// ---------------------------------------------------------------------------

test("an impure Python function is turned away with the screen's reason, never a guessed list", () => {
  const result = extractPythonAssumptions(
    "def pick(items):\n    import random\n    return random.choice(items)\n",
  );
  assert.equal(result.testable, false);
  assert.equal(result.status, "can't test this yet");
  assert.deepEqual(result.assumptions, []);
});

test("a function that does not parse is turned away, never extracted from", () => {
  const result = extractPythonAssumptions("def broken(:\n    return 1\n");
  assert.equal(result.testable, false);
  assert.deepEqual(result.assumptions, []);
});

test("a bare lambda extracts under the name fn, and a bound lambda under its name", () => {
  const bare = extractPythonAssumptions("lambda a, b: a / b\n");
  assert.equal(bare.testable, true);
  assert.equal(bare.functionName, "fn");
  const bound = extractPythonAssumptions("divide = lambda a, b: a / b\n");
  assert.equal(bound.testable, true);
  assert.equal(bound.functionName, "divide");
});

test("extractAllPython reads every top-level def in a module, in source order", () => {
  const results = extractAllPython(
    "def first(x):\n    return x % 4 == 0\n\n\ndef second(x):\n    return x\n",
  );
  assert.deepEqual(results.map((result) => result.functionName), ["first", "second"]);
  assert.deepEqual(
    results[0].assumptions.map((entry) => entry.inputClass),
    ["century-rule"],
  );
  assert.deepEqual(results[1].assumptions, []);
});

test("the language module exposes the extract stage, and the Python adapter is registered", () => {
  const viaModule = extractPython("def f(year):\n    return year % 4 == 0\n");
  assert.equal(viaModule.testable, true);
  assert.equal(viaModule.assumptions[0].inputClass, "century-rule");
  // Registration landed as its own change (card 203) once every
  // stage existed: .py files route to the Python adapter.
  assert.equal(adapterForFile("example.py"), pythonAdapter);
});

test("assumptions carry the shared shape the battery consumes", () => {
  const result = extractPythonAssumptions("def f(year):\n    return year % 4 == 0\n");
  const [entry] = result.assumptions;
  assert.equal(entry.id, "f:leap-year-modulo-four-only:century-rule");
  assert.equal(entry.function, "f");
  assert.equal(entry.ruleId, "leap-year-modulo-four-only");
  assert.equal(entry.caseTemplate.id, entry.id);
  assert.equal(entry.caseTemplate.assumption, entry.assumption);
});

// ---------------------------------------------------------------------------
// Split constructs
// ---------------------------------------------------------------------------

test("split-constructs: a counted split on a single space lists the three counting classes", () => {
  const source = 'def count_words(text):\n    """Count the words. Empty text has 0 words."""\n    return len(text.split(" "))\n';
  assert.deepEqual(classes(source), ["empty-text", "repeated-spaces", "leading-trailing-spaces"]);
});

test("split-constructs: a fixed part of a space split, read and indexed, lists the missing and empty part classes", () => {
  const source = 'def initials(name):\n    parts = name.split(" ")\n    return parts[0][0] + parts[1][0]\n';
  assert.deepEqual(classes(source), ["missing-second-part", "repeated-space-empty-part"]);
});

test("split-constructs: reading only the first part, and splitting on whitespace, list nothing", () => {
  assert.deepEqual(classes('def first(name):\n    parts = name.split(" ")\n    return parts[0]\n'), []);
  assert.deepEqual(classes("def count_words(text):\n    return len(text.split())\n"), []);
});

test("split-constructs: index 1 of a dot split lists the three extension classes", () => {
  const source = 'def ext(filename):\n    return filename.split(".")[1]\n';
  assert.deepEqual(classes(source), ["multiple-dots", "no-dot", "dotfile"]);
});

// ---------------------------------------------------------------------------
// Division
// ---------------------------------------------------------------------------

test("division: dividing by a length lists the empty case", () => {
  const source = "def average(numbers):\n    return sum(numbers) / len(numbers)\n";
  assert.deepEqual(classes(source), ["empty-list"]);
});

test("division: a length guard before the division silences the empty case", () => {
  const source = "def average(numbers):\n    if not numbers:\n        return 0\n    return sum(numbers) / len(numbers)\n";
  assert.deepEqual(classes(source), []);
});

test("division: a caller-supplied divisor the contract covers lists the zero case only unguarded", () => {
  const promised = 'def share(total, count):\n    """Share total between count people, or 0 when count is zero."""\n    return total / count\n';
  assert.deepEqual(classes(promised), ["zero-divisor"]);
  const guarded = 'def share(total, count):\n    """Share total between count people, or 0 when count is zero."""\n    if count == 0:\n        return 0\n    return total / count\n';
  assert.deepEqual(classes(guarded), []);
});

// ---------------------------------------------------------------------------
// Number and date families
// ---------------------------------------------------------------------------

test("leap-year-modulo-four-only: % 4 == 0 alone lists the century case; a % 100 term silences it", () => {
  assert.deepEqual(classes("def leap(year):\n    return year % 4 == 0\n"), ["century-rule"]);
  assert.deepEqual(
    classes("def leap(year):\n    return year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)\n"),
    [],
  );
});

test("builtin-round-half: round() against a halves-up contract lists banker's rounding", () => {
  const source = 'def round_half_up(value):\n    """Round to the nearest whole number, halves rounding up."""\n    return round(value)\n';
  assert.deepEqual(classes(source), ["bankers-rounding"]);
  const noContract = "def round_it(value):\n    return round(value)\n";
  assert.deepEqual(classes(noContract), []);
});

test("year-difference-age: a difference of years against an age contract lists the birthday boundary", () => {
  const source = 'def age(born, today):\n    """Return the age in whole years."""\n    return today.year - born.year\n';
  assert.deepEqual(classes(source), ["birthday-boundary"]);
});

test("month-add-without-clamp: replace(month=... + 1) lists the clamp and rollover cases", () => {
  const source = "def next_month(day):\n    return day.replace(month=day.month + 1)\n";
  assert.deepEqual(classes(source), ["month-end-no-clamp", "december-rollover"]);
});

test("date-format-padding: raw month and day interpolation lists the padding case; a format spec silences it", () => {
  const source = 'def fmt(day):\n    """Format as "YYYY-MM-DD"."""\n    return f"{day.year}-{day.month}-{day.day}"\n';
  assert.deepEqual(classes(source), ["missing-zero-padding"]);
  const padded = 'def fmt(day):\n    """Format as "YYYY-MM-DD"."""\n    return f"{day.year}-{day.month:02d}-{day.day:02d}"\n';
  assert.deepEqual(classes(padded), []);
});

// ---------------------------------------------------------------------------
// Record and collection families
// ---------------------------------------------------------------------------

test("deep-subscript-without-guard: a chained key read off a parameter lists the missing case", () => {
  const source = 'def city(user):\n    """Return the city, or None if the user has no address on file."""\n    return user["address"]["city"]\n';
  assert.deepEqual(classes(source), ["missing-address"]);
  assert.deepEqual(classes('def city(user):\n    return user["city"]\n'), []);
});

test("string-key-dedupe: a dictionary keyed by str(value) against a distinct-types contract lists coercion", () => {
  const source = 'def unique(values):\n    """Values of different types are distinct."""\n    seen = {}\n    for value in values:\n        seen[str(value)] = True\n    return list(seen.keys())\n';
  assert.deepEqual(classes(source), ["type-coercion"]);
});

test("middle-index-without-sort: the middle element read lists both cases; a sort silences them", () => {
  const source = "def median(numbers):\n    mid = len(numbers) // 2\n    return numbers[mid]\n";
  assert.deepEqual(classes(source), ["unsorted-input", "even-length"]);
  const sorted = "def median(numbers):\n    ordered = sorted(numbers)\n    return ordered[len(ordered) // 2]\n";
  assert.deepEqual(classes(sorted), []);
});

test("mutates-input: a mutating call against an unchanged contract lists mutation; no promise, no entry", () => {
  const promised = 'def sort_desc(numbers):\n    """Return a new list, largest first. The original list is left unchanged."""\n    numbers.sort(reverse=True)\n    return numbers\n';
  assert.deepEqual(classes(promised), ["mutates-input"]);
  const unpromised = "def fill(item, basket):\n    basket.append(item)\n    return basket\n";
  assert.deepEqual(classes(unpromised), []);
});

test("mutable-default-argument: a list default lists the shared default; an immutable default does not", () => {
  const source = "def add(item, basket=[]):\n    basket.append(item)\n    return basket\n";
  assert.deepEqual(classes(source), ["mutable-default-argument"]);
  assert.deepEqual(classes("def first(items, default=None):\n    return items[0] if items else default\n"), []);
});

test("shallow-copy: copy.copy against a deep-copy contract lists the shallow case", () => {
  const source = 'def clone(config):\n    """Return a deep copy of the configuration."""\n    return copy.copy(config)\n';
  assert.deepEqual(classes(source), ["shallow-copy"]);
});

test("or-fallback-on-stored-value: a .get() result falling back through or lists the falsy case", () => {
  const source = "def setting(settings, key, default):\n    return settings.get(key) or default\n";
  assert.deepEqual(classes(source), ["falsy-stored-value"]);
});

// ---------------------------------------------------------------------------
// Text and sequence families
// ---------------------------------------------------------------------------

test("bool-of-string: bool(text) against a true/false contract lists the non-empty case", () => {
  const source = 'def parse_flag(text):\n    """Convert text: "true" in any case is True, "false" in any case is False."""\n    return bool(text)\n';
  assert.deepEqual(classes(source), ["nonempty-string-is-true"]);
});

test("title-case-shape: .title() against an apostrophe contract lists the split case", () => {
  const source = 'def title_it(text):\n    """Capitalise each word. Apostrophes inside a word do not start a new word."""\n    return text.title()\n';
  assert.deepEqual(classes(source), ["apostrophe-word-split"]);
});

test("sorted-index-without-dedupe: sorted(...)[-2] against a distinct contract lists the duplicate case", () => {
  const source = 'def second(numbers):\n    """Return the second largest distinct number."""\n    return sorted(numbers)[-2]\n';
  assert.deepEqual(classes(source), ["duplicate-maximum"]);
  const deduped = 'def second(numbers):\n    """Return the second largest distinct number."""\n    return sorted(set(numbers))[-2]\n';
  assert.deepEqual(classes(deduped), []);
});

test("flat-without-depth: two for clauses against an any-depth contract list the one-level case", () => {
  const source = 'def flatten(nested):\n    """Return every value, at any depth."""\n    return [item for sublist in nested for item in sublist]\n';
  assert.deepEqual(classes(source), ["flattens-one-level-only"]);
});

test("paging-slice-offset: a page product slice against a from-one contract lists the off-by-one case", () => {
  const source = 'def page_of(items, page, per_page):\n    """Return one page. Pages are numbered from 1."""\n    start = page * per_page\n    return items[start:start + per_page]\n';
  assert.deepEqual(classes(source), ["page-off-by-one"]);
  const adjusted = 'def page_of(items, page, per_page):\n    """Return one page. Pages are numbered from 1."""\n    start = (page - 1) * per_page\n    return items[start:start + per_page]\n';
  assert.deepEqual(classes(adjusted), []);
});

test("zip-truncation: zip against an every-element contract lists the truncation case", () => {
  const source = 'def pair_up(first, second):\n    """Pair every element: when one list is shorter, the missing partner is None."""\n    return list(zip(first, second))\n';
  assert.deepEqual(classes(source), ["unequal-length-truncation"]);
});

test("case-sensitive-membership: a lowercase vowel test against an any-case contract lists the missed case", () => {
  const source = 'def vowels(text):\n    """Count the vowels, in any letter case."""\n    return sum(1 for char in text if char in "aeiou")\n';
  assert.deepEqual(classes(source), ["uppercase-vowels-missed"]);
  const folded = 'def vowels(text):\n    """Count the vowels, in any letter case."""\n    return sum(1 for char in text.lower() if char in "aeiou")\n';
  assert.deepEqual(classes(folded), []);
});

test("palindrome-without-normalisation: a reverse comparison lists the case and space cases", () => {
  const source = 'def pal(text):\n    """Return True if text reads the same both ways. Letter case and spaces are ignored."""\n    return text == text[::-1]\n';
  assert.deepEqual(classes(source), ["case-not-normalised", "spaces-not-ignored"]);
});

test("fixed-part-unpack: three names unpacked from a colon split against a two-part contract", () => {
  const source = 'def to_seconds(text):\n    """Convert a duration in "HH:MM:SS" or "MM:SS" form to seconds."""\n    hours, minutes, seconds = (int(part) for part in text.split(":"))\n    return hours * 3600 + minutes * 60 + seconds\n';
  assert.deepEqual(classes(source), ["two-part-duration"]);
});

// ---------------------------------------------------------------------------
// Boundary and arithmetic families
// ---------------------------------------------------------------------------

test("boundary-comparison: an exclusive threshold against an or-more contract lists the boundary case", () => {
  const source = 'def grade(score):\n    """90 or more is A, 80 or more is B, below that is F."""\n    if score >= 90:\n        return "A"\n    elif score > 80:\n        return "B"\n    else:\n        return "F"\n';
  assert.deepEqual(classes(source), ["grade-boundary-exclusive"]);
});

test("boundary-comparison: len() compared with > against an at-least contract lists the off-by-one case", () => {
  const source = 'def valid(password):\n    """Return True if the password is at least 8 characters long."""\n    return len(password) > 8\n';
  assert.deepEqual(classes(source), ["minimum-length-off-by-one"]);
  const inclusive = 'def valid(password):\n    """Return True if the password is at least 8 characters long."""\n    return len(password) >= 8\n';
  assert.deepEqual(classes(inclusive), []);
});

test("percent-subtracted-as-amount: a percent subtracted whole lists the flat-amount case", () => {
  const source = 'def discounted(price, percent):\n    """Return the price after a percentage discount."""\n    return price - percent\n';
  assert.deepEqual(classes(source), ["percent-subtracted-as-amount"]);
  const scaled = 'def discounted(price, percent):\n    """Return the price after a percentage discount."""\n    return price - price * percent / 100\n';
  assert.deepEqual(classes(scaled), []);
});

test("unrounded-sum: a summed total against a rounded contract lists the float case; round() silences it", () => {
  const source = 'def total(prices):\n    """Return the total, rounded to the nearest penny."""\n    return sum(prices)\n';
  assert.deepEqual(classes(source), ["floating-point-money-total"]);
  const rounded = 'def total(prices):\n    """Return the total, rounded to the nearest penny."""\n    return round(sum(prices), 2)\n';
  assert.deepEqual(classes(rounded), []);
});

// ---------------------------------------------------------------------------
// Corpus self-check: the locked Python benchmark corpus
// ---------------------------------------------------------------------------

const corpusDir = join(homedir(), "workspace", "blindmerge", "benchmark", "python");
const corpusPresent = existsSync(join(corpusDir, "functions.py")) &&
  existsSync(join(corpusDir, "claims.json"));

test("corpus self-check: claims over the locked Python corpus against its ground truth", { skip: !corpusPresent }, () => {
  const source = readFileSync(join(corpusDir, "functions.py"), "utf8");
  const truth = JSON.parse(readFileSync(join(corpusDir, "claims.json"), "utf8")).claims;
  const results = extractAllPython(source);
  assert.equal(results.length, 40, "the corpus holds 40 functions");
  assert.ok(results.every((result) => result.testable), "every corpus function is testable");
  const claims = toHarnessClaims(results);
  const key = (claim) => `${claim.function}|${claim.inputClass}`;
  const truthKeys = new Set(truth.map(key));
  const matched = truth.filter((claim) => claims.some((own) => key(own) === key(claim)));
  const falseClaims = claims.filter((claim) => !truthKeys.has(key(claim)));
  // The measured self-check at this card: every ground-truth
  // entry matched, and no claim the ground truth does not hold.
  // The formal gate (100 percent precision on this corpus) is
  // the later Reviewer card; these numbers are pinned here so a
  // regression in either direction fails this test.
  assert.deepEqual(falseClaims, [], "no claims outside the ground truth");
  assert.equal(matched.length, 38, "all 38 ground-truth entries matched");
  assert.equal(claims.length, 38, "exactly the ground truth's claims are emitted");
});
