// Input battery tests. Run with: npm test
//
// Every behaviour in the done criteria has a test here: every
// assumption the extractor can emit has at least one targeted input
// designed to break it (checked per fixture, and as a whole against
// the extractor's own class list), the standard battery is applied
// where meaningful and skipped where not, generation is fully
// deterministic, the battery is capped with the cap and the count
// visible, users can add their own inputs, and every generated input
// executes through the sandbox runner into a wall-ready result.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  BATTERY_CAP,
  STANDARD_KINDS,
  generateBattery,
  runBattery,
  batteryLine,
  coveredInputClasses,
} from "../src/battery/generate.js";
import { extractAssumptions } from "../src/extractor/extract.js";
import { argsToJson } from "../src/runner/serialize.js";
import { renderWall, summaryLine } from "../src/wall/render.js";

const FIXTURES = [
  `/** Returns the average of a list of numbers. Returns 0 for an empty list. */
   function average(numbers) { const total = numbers.reduce((sum, n) => sum + n, 0); return total / numbers.length; }`,
  `/** Counts the words in a piece of text. Empty text has 0 words. */
   function countWords(text) { return text.split(" ").length; }`,
  `/** Returns a person's initials from their name. */
   function getInitials(fullName) { const parts = fullName.trim().split(" "); return (parts[0][0] + parts[1][0]).toUpperCase(); }`,
  `/** Returns the largest number in the array. */
   function findMax(numbers) { const sorted = [...numbers].sort(); return sorted[sorted.length - 1]; }`,
  `/** Returns true if the given year is a leap year. */
   function isLeapYear(year) { return year % 4 === 0; }`,
  `/** Deep-clones an object, preserving all values. */
   function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }`,
  `/** Returns the unique values from an array, in the order they first appear. */
   function uniqueValues(values) { const seen = {}; for (const value of values) { seen[value] = true; } return Object.keys(seen); }`,
  `/** Converts an array of numeric strings to an array of numbers. */
   function convertToNumbers(strings) { return strings.map(parseInt); }`,
  `/** Formats a Date as "YYYY-MM-DD". */
   function formatDate(date) { const year = date.getFullYear(); const month = date.getMonth(); const day = date.getDate(); const mm = String(month).padStart(2, "0"); const dd = String(day).padStart(2, "0"); return \`\${year}-\${mm}-\${dd}\`; }`,
  `/** Returns a person's age in whole years on the given date. */
   function calculateAge(dateOfBirth, today) { return today.getFullYear() - dateOfBirth.getFullYear(); }`,
  `/** Returns the median of a list of numbers. */
   function median(numbers) { const mid = Math.floor(numbers.length / 2); return numbers[mid]; }`,
  `/** Returns a file's extension without the dot. Returns an empty string when the file has no extension. */
   function getFileExtension(filename) { return filename.split(".")[1]; }`,
  `/** Rounds an amount to two decimal places (nearest penny). */
   function roundPrice(amount) { return Math.round(amount * 100) / 100; }`,
  `/** Returns the whole number of calendar days between two dates. */
   function daysBetween(startDate, endDate) { const msPerDay = 1000 * 60 * 60 * 24; return Math.floor((endDate - startDate) / msPerDay); }`,
  `function hasValue(values, target) { return values.indexOf(target) !== -1; }`,
  `/** Clamps a value into the range 0 to 100. */
   function clampPercent(value) { return Math.min(value, 100); }`,
  `function isOdd(n) { return n % 2 === 1; }`,
  `/** Returns the postcode from a user record, or undefined when the user has no address on file. */
   function readPostcode(user) { return user.address.postcode; }`,
  `/** Returns the domain of a URL, without any port. */
   function getDomain(url) { return url.split("/")[2]; }`,
  `/** Returns the value of a key=value pair, percent-decoded. */
   function pairValue(pair) { const parts = pair.split("="); return parts[1]; }`,
];

test("every extracted assumption has at least one targeted case", () => {
  for (const source of FIXTURES) {
    const extraction = extractAssumptions(source);
    assert.equal(extraction.testable, true, source.slice(0, 60));
    assert.ok(extraction.assumptions.length > 0, source.slice(0, 60));
    const battery = generateBattery(source);
    const targetedIds = new Set(
      battery.cases.filter((c) => c.kind === "targeted").map((c) => c.id),
    );
    for (const entry of extraction.assumptions) {
      assert.ok(targetedIds.has(entry.id), `${entry.inputClass} has no targeted case`);
      const testCase = battery.cases.find((c) => c.id === entry.id);
      assert.equal(testCase.inputClass, entry.inputClass);
      assert.equal(testCase.assumption, entry.assumption);
      assert.ok(Array.isArray(testCase.args));
    }
    assert.equal(battery.counts.targeted, extraction.assumptions.length);
  }
});

test("every input class the extractor can emit has a dedicated builder", () => {
  const text = readFileSync(new URL("../src/extractor/extract.js", import.meta.url), "utf8");
  const literals = [...new Set(
    [...text.matchAll(/inputClass:\s*"([^"]+)"/g)].map((m) => m[1]),
  )].sort();
  assert.ok(literals.length >= 60, "extractor class list should be substantial");
  const covered = coveredInputClasses();
  for (const inputClass of literals) {
    assert.ok(covered.includes(inputClass), `no battery builder for ${inputClass}`);
  }
  // The division rule's two classes are built by template, not by a
  // literal in the extractor source; both must be covered too.
  assert.ok(covered.includes("zero-divisor"));
  assert.ok(covered.includes("zero-total"));
});

test("targeted inputs match the breaking shape each class describes", () => {
  const byClass = (source) => {
    const battery = generateBattery(source);
    const map = {};
    for (const c of battery.cases) {
      if (c.kind === "targeted") map[c.inputClass] = c.args;
    }
    return map;
  };
  assert.deepEqual(byClass(FIXTURES[0])["empty-array"], [[]]);
  assert.deepEqual(byClass(FIXTURES[0])["sum-overflow"], [[1e308, 1e308]]);
  assert.deepEqual(byClass(FIXTURES[4])["century-rule"], [1900]);
  assert.deepEqual(byClass(FIXTURES[12])["floating-point-halfway"], [1.005]);
  assert.deepEqual(byClass(FIXTURES[16])["negative-modulo"], [-3]);
  assert.deepEqual(byClass(FIXTURES[15])["negative-value"], [-5]);
  assert.deepEqual(byClass(FIXTURES[11])["multiple-dots"], ["archive.tar.gz"]);
  assert.deepEqual(byClass(FIXTURES[11])["dotfile"], [".gitignore"]);
  assert.deepEqual(byClass(FIXTURES[3])["lexicographic-sort"], [[10, 9, 80, 4]]);
  assert.deepEqual(byClass(FIXTURES[9])["birthday-boundary"], [961027200000, 1768435200000]);
  assert.deepEqual(
    byClass(FIXTURES[13])["dst-24h-assumption"],
    [1768435200000, 1768518000000],
  );
  const lookup = byClass(FIXTURES[14])["nan-lookup"];
  assert.ok(Number.isNaN(lookup[0][0]) && Number.isNaN(lookup[1]));
  const clone = byClass(FIXTURES[5]);
  assert.ok("missing" in clone["undefined-keys-dropped"][0]);
  assert.equal(clone["undefined-keys-dropped"][0].missing, undefined);
  assert.ok(Number.isNaN(clone["nan-infinity-to-null"][0].ratio));
});

test("the standard battery applies where meaningful and skips where not", () => {
  assert.deepEqual([...STANDARD_KINDS], [
    "empty", "null", "huge", "unicode", "negative", "out-of-order", "boundary",
    "missing-field",
  ]);
  // Numbers: no empty, unicode or out-of-order form exists.
  const add = generateBattery("function add(a, b) { return a + b; }");
  const addProbes = new Set(add.cases.map((c) => c.probe).filter(Boolean));
  assert.deepEqual([...addProbes].sort(), ["boundary", "huge", "negative", "null"]);
  // Text: no negative or out-of-order form exists.
  const shout = generateBattery("const shout = (word) => word.toUpperCase();");
  const shoutProbes = new Set(shout.cases.map((c) => c.probe).filter(Boolean));
  assert.deepEqual([...shoutProbes].sort(), ["boundary", "empty", "huge", "null", "unicode"]);
  // Lists: every kind but missing-field has a meaningful form for
  // a numeric list; missing-field removes a property the body reads
  // on an element, which only object elements have.
  const sum = generateBattery(
    "/** Returns the sum of a list of numbers. An empty list sums to 0. */ " +
    "function sumNumbers(numbers) { return numbers.reduce((s, n) => s + n, 0); }",
  );
  const sumProbes = new Set(sum.cases.map((c) => c.probe).filter(Boolean));
  assert.deepEqual(
    [...sumProbes].sort(),
    [...STANDARD_KINDS].filter((kind) => kind !== "missing-field").sort(),
  );
});

test("generation is deterministic: repeated runs are identical", () => {
  for (const source of FIXTURES) {
    const first = generateBattery(source);
    const signature = (battery) => JSON.stringify(
      battery.cases.map((c) => [c.id, argsToJson(c.args)]),
    );
    for (let k = 0; k < 3; k += 1) {
      assert.equal(signature(generateBattery(source)), signature(first));
    }
    assert.equal(generateBattery(source).total, first.total);
  }
});

test("a supplied extraction gives the same battery as a fresh one", () => {
  const source = FIXTURES[1];
  const direct = generateBattery(source);
  const supplied = generateBattery(source, { extraction: extractAssumptions(source) });
  assert.deepEqual(
    supplied.cases.map((c) => c.id),
    direct.cases.map((c) => c.id),
  );
});

test("the cap bounds the battery and the cap and count are visible", () => {
  const wide = "function wide(a, b, c, d, e, f, g, h) { return a + b + c + d + e + f + g + h; }";
  const battery = generateBattery(wide);
  assert.equal(battery.cap, BATTERY_CAP);
  assert.ok(battery.generated > battery.cap, "the wide function should overflow the cap");
  assert.equal(battery.total, BATTERY_CAP);
  assert.equal(battery.truncated, true);
  assert.match(batteryLine(battery), new RegExp(`cap ${BATTERY_CAP}`));
  assert.match(batteryLine(battery), new RegExp(`${BATTERY_CAP} inputs`));
  assert.match(batteryLine(battery), /held back by the cap/);

  const small = generateBattery(wide, { cap: 5 });
  assert.equal(small.total, 5);
  assert.equal(small.cap, 5);
  // Targeted cases are ordered first, so a tight cap holds back
  // standard probes rather than an assumption's breaking input.
  const words = generateBattery(FIXTURES[1], { cap: 5 });
  assert.equal(words.counts.targeted, 4);
  assert.equal(words.total, 5);
  assert.throws(() => generateBattery(wide, { cap: 0 }), TypeError);
});

test("users can add their own inputs", () => {
  const battery = generateBattery(FIXTURES[1], {
    customInputs: [["custom words here"], ["second custom input"]],
  });
  const custom = battery.cases.filter((c) => c.kind === "custom");
  assert.equal(custom.length, 2);
  assert.deepEqual(custom[0].args, ["custom words here"]);
  assert.equal(custom[0].assumption, "User-supplied input");
  // Custom inputs sit after targeted cases and before standard ones.
  const kinds = battery.cases.map((c) => c.kind);
  assert.ok(kinds.indexOf("custom") > kinds.lastIndexOf("targeted"));
  assert.ok(kinds.indexOf("custom") < kinds.indexOf("standard"));
  assert.throws(
    () => generateBattery(FIXTURES[1], { customInputs: ["not-a-list"] }),
    TypeError,
  );
});

test("no call runs twice: user inputs dedupe against targeted cases and each other", () => {
  const assertNoDuplicateCalls = (battery) => {
    const signatures = battery.cases.map((c) => argsToJson(c.args));
    assert.equal(new Set(signatures).size, battery.cases.length);
  };

  // The same user input twice keeps only its first case, so the
  // count stays a count of distinct calls.
  const twice = generateBattery(FIXTURES[1], {
    customInputs: [["probe words"], ["probe words"]],
  });
  assert.equal(twice.counts.custom, 1);
  assertNoDuplicateCalls(twice);

  // A user input repeating a targeted case's args adds no case:
  // the targeted case already runs that exact call, and it keeps
  // its place — it carries the assumption the input was designed
  // to break. (For countWords, the empty-text targeted case runs
  // [""].)
  const baseline = generateBattery(FIXTURES[1]);
  const repeatsTargeted = generateBattery(FIXTURES[1], { customInputs: [[""]] });
  assert.equal(repeatsTargeted.counts.custom, 0);
  assert.equal(repeatsTargeted.counts.targeted, baseline.counts.targeted);
  assert.equal(repeatsTargeted.total, baseline.total);
  assertNoDuplicateCalls(repeatsTargeted);

  // A user input repeating a standard probe still takes the
  // probe's place, as before: one case, and it is the user's.
  const repeatsStandard = generateBattery(FIXTURES[1], { customInputs: [[null]] });
  assert.equal(repeatsStandard.counts.custom, 1);
  assert.equal(repeatsStandard.total, baseline.total);
  assertNoDuplicateCalls(repeatsStandard);
});

test("generated cases carry no expected values", () => {
  for (const source of FIXTURES) {
    for (const testCase of generateBattery(source).cases) {
      assert.ok(!("expected" in testCase), testCase.id);
    }
  }
});

test("out-of-scope functions get an empty battery with the plain-language reason", () => {
  const battery = generateBattery("function stamp() { return Date.now(); }");
  assert.equal(battery.testable, false);
  assert.deepEqual(battery.cases, []);
  assert.equal(battery.total, 0);
  assert.match(battery.rejectionReason, /current time/);
  assert.match(batteryLine(battery), /no inputs/);
});

test("every generated input executes through the runner onto the wall", async () => {
  const source = FIXTURES[2]; // getInitials
  const { battery, result } = await runBattery(source);
  assert.equal(result.rejected, false);
  assert.equal(result.rows.length, battery.total);
  assert.equal(result.summary.inputs, battery.total);
  // The missing-second-part input breaks its assumption in the runner:
  // reading the second part of a one-word name throws.
  const entry = extractAssumptions(source).assumptions
    .find((a) => a.inputClass === "missing-second-part");
  const row = result.rows.find((r) => r.caseId === entry.id);
  assert.equal(row.status, "broke");
  assert.equal(row.outcome, "threw");
  // The wall renders the run with the permitted summary phrasing.
  const wall = renderWall(result);
  assert.ok(wall.includes(summaryLine(result.summary)));
  assert.ok(wall.includes(`tested against ${battery.total} inputs`));
});

test("a full battery run stays small: the average proof is a handful of rows", async () => {
  const { battery, result } = await runBattery(FIXTURES[0]);
  assert.ok(battery.total <= BATTERY_CAP);
  assert.equal(result.rows.length, battery.total);
  const overflow = result.rows.find((r) => r.caseId.endsWith("sum-overflow"));
  assert.ok(overflow.input.includes("average("));
  assert.equal(overflow.output, "Infinity");
});

test("runBattery on an out-of-scope function returns the runner's rejection", async () => {
  const { battery, result } = await runBattery(
    "function stamp() { return Date.now(); }",
  );
  assert.equal(battery.total, 0);
  assert.equal(result.rejected, true);
  assert.deepEqual(result.rows, []);
});

test("a parameter named undefined is the primary for construct-less builders", () => {
  // Builders with no construct of their own pass an entry without
  // one, and primary's name loop then tests parameter names against
  // the string "undefined" (the coercion RegExp.test applied to the
  // missing value before the strict typing). A parameter literally
  // named undefined is therefore selected ahead of the role
  // fallback, in whichever position it is declared. This pins the
  // behaviour the strict typing briefly changed by passing an empty
  // construct instead.
  const first = generateBattery(
    `function countWords(undefined, text) { return text.split(" ").length; }`,
  );
  const emptyTextFirst = first.cases
    .find((c) => c.kind === "targeted" && c.inputClass === "empty-text");
  assert.deepEqual(emptyTextFirst.args, ["", "hello world"]);

  const second = generateBattery(
    `function countWords(text, undefined) { return text.split(" ").length; }`,
  );
  const emptyTextSecond = second.cases
    .find((c) => c.kind === "targeted" && c.inputClass === "empty-text");
  assert.deepEqual(emptyTextSecond.args, ["hello world", ""]);
});

// ---------------------------------------------------------------------------
// Card 196 (the card 192 fix, part 1): object elements shaped from
// the properties the body reads on them. The gate zero fixture is
// the regression case: its body reads price and quantity on each
// element, and before this change the battery fed it { id: n }
// elements carrying neither field, so every basket probe computed
// with undefined fields and returned NaN.
// ---------------------------------------------------------------------------

const GATE_ZERO_UNGUARDED = `function calculateTotal(items, discountPercent) {
  let subtotal = 0;
  for (const item of items) {
    subtotal += item.price * item.quantity;
  }
  const discount = subtotal * (discountPercent / 100);
  const total = subtotal - discount;
  return Number(total.toFixed(2));
}`;

const GATE_ZERO_GUARDED = `function calculateTotalGuarded(items, discountPercent) {
  if (!Array.isArray(items)) items = [];
  const lines = items.filter((item) => item.price >= 0 && item.quantity > 0);
  const rate = Math.min(100, Math.max(0, discountPercent));
  let subtotal = 0;
  for (const item of lines) {
    subtotal += item.price * item.quantity;
  }
  const discount = subtotal * (rate / 100);
  return Number((subtotal - discount).toFixed(2));
}`;

test("object elements are shaped from the properties the body reads on them", () => {
  const battery = generateBattery(GATE_ZERO_UNGUARDED);
  assert.deepEqual(battery.baselineArgs, [
    [{ price: 1, quantity: 1 }, { price: 1, quantity: 1 }],
    10,
  ]);
  const probe = (kind) => battery.cases.find(
    (c) => c.kind === "standard" && c.param === "items" && c.probe === kind,
  );
  assert.deepEqual(probe("boundary").args[0], [{ price: 1, quantity: 1 }]);
  assert.deepEqual(probe("out-of-order").args[0], [
    { price: 1, quantity: 1 },
    { price: 1, quantity: 1 },
    { price: 1, quantity: 1 },
  ]);
  const huge = probe("huge").args[0];
  assert.equal(huge.length, 256);
  assert.deepEqual(huge[255], { price: 1, quantity: 1 });
  // Two probes vary the element itself: one sets a numeric field
  // negative, one removes a field the body reads.
  assert.deepEqual(probe("negative").args[0], [{ price: -1, quantity: 1 }]);
  assert.deepEqual(probe("missing-field").args[0], [{ quantity: 1 }]);
});

test("element shapes are read from callbacks, destructuring and index reads too", () => {
  const byCallback = generateBattery(
    "function totalPrice(products) { return products.reduce((sum, product) => sum + product.price, 0); }",
  );
  assert.deepEqual(byCallback.baselineArgs, [[{ price: 1 }, { price: 1 }]]);
  const byDestructuring = generateBattery(
    "function labelOrders(orders) { return orders.map(({ code }) => code); }",
  );
  assert.deepEqual(byDestructuring.baselineArgs, [[{ code: "value" }, { code: "value" }]]);
  const byIndex = generateBattery(
    "function firstPrice(items) { return items[0].price; }",
  );
  assert.deepEqual(byIndex.baselineArgs, [[{ price: 1 }, { price: 1 }]]);
});

test("elements the body reads no property from keep the fixed shapes", () => {
  const battery = generateBattery(
    "function countItems(items) { return items.length; }",
  );
  assert.deepEqual(battery.baselineArgs, [[{ id: 1 }, { id: 2 }]]);
  const probes = Object.fromEntries(
    battery.cases
      .filter((c) => c.kind === "standard" && c.param === "items")
      .map((c) => [c.probe, c.args[0]]),
  );
  assert.deepEqual(probes["out-of-order"], [{ id: 3 }, { id: 1 }, { id: 2 }]);
  assert.deepEqual(probes["boundary"], [{ id: 1 }]);
  assert.equal(probes["negative"], undefined);
  assert.equal(probes["missing-field"], undefined);
});

test("inherited Object.prototype members read on elements are not shaped as fields", async () => {
  // Regression, from the PR #74 review: toString, valueOf and
  // hasOwnProperty are members every object inherits, not data
  // fields. Shaping an element with an own property of one of
  // those names shadows the inherited member with a string, so the
  // body's own call throws on an input the battery invented: the
  // baseline, huge, out-of-order and boundary rows all recorded
  // broke for a clean function, and through the scan path the
  // function was not scanned at all. A body that reads only
  // inherited members on its elements must get the fixed { id: n }
  // shapes, exactly as before element shaping.
  const byToString = "function stringifyElements(items) { return items.map((x) => x.toString()); }";
  const battery = generateBattery(byToString);
  assert.deepEqual(battery.baselineArgs, [[{ id: 1 }, { id: 2 }]]);
  const probes = Object.fromEntries(
    battery.cases
      .filter((c) => c.kind === "standard" && c.param === "items")
      .map((c) => [c.probe, c.args[0]]),
  );
  assert.deepEqual(probes["out-of-order"], [{ id: 3 }, { id: 1 }, { id: 2 }]);
  assert.deepEqual(probes["boundary"], [{ id: 1 }]);
  assert.equal(probes["negative"], undefined);
  assert.equal(probes["missing-field"], undefined);

  const { result } = await runBattery(byToString);
  const broke = result.rows.filter((r) => r.status === "broke");
  assert.deepEqual(
    broke.map((r) => r.caseId),
    ["stringifyElements:standard:items:null"],
  );

  // The same mechanism covers the other inherited members.
  const byValueOf = generateBattery(
    "function totalValues(items) { return items.reduce((sum, x) => sum + x.valueOf(), 0); }",
  );
  assert.deepEqual(byValueOf.baselineArgs, [[{ id: 1 }, { id: 2 }]]);
  const byHasOwnProperty = generateBattery(
    "function countPriced(items) { return items.filter((x) => x.hasOwnProperty('price')).length; }",
  );
  assert.deepEqual(byHasOwnProperty.baselineArgs, [[{ id: 1 }, { id: 2 }]]);

  // A body that reads a real field alongside an inherited member
  // shapes from the real field only, and the member call still
  // lands on the prototype.
  const mixed = generateBattery(
    "function labelPrices(items) { return items.map((x) => x.price + x.toString()); }",
  );
  assert.deepEqual(mixed.baselineArgs, [[{ price: 1 }, { price: 1 }]]);
});

test("the gate zero fixture's probes return real totals instead of NaN", async () => {
  const { battery, result } = await runBattery(GATE_ZERO_UNGUARDED, {
    customInputs: [generateBattery(GATE_ZERO_UNGUARDED).baselineArgs],
  });
  const row = (id) => result.rows.find((r) => r.caseId === id);
  // The baseline call itself: two elements at price 1 and quantity
  // 1, less the 10 percent baseline discount.
  assert.equal(row("calculateTotal:custom:1").value, 1.8);
  assert.equal(row("calculateTotal:standard:items:empty").value, 0);
  assert.equal(row("calculateTotal:standard:items:huge").value, 230.4);
  assert.equal(row("calculateTotal:standard:items:negative").value, -0.9);
  assert.equal(row("calculateTotal:standard:items:out-of-order").value, 2.7);
  assert.equal(row("calculateTotal:standard:items:boundary").value, 0.9);
  const nullRow = row("calculateTotal:standard:items:null");
  assert.equal(nullRow.status, "broke");
  assert.equal(nullRow.outcome, "threw");
  // The one deliberate exception: the missing-field probe's element
  // lacks the price field on purpose, so its NaN is the probe's
  // finding, not a degeneration of an ordinary probe.
  const missing = row("calculateTotal:standard:items:missing-field");
  assert.ok(Number.isNaN(missing.value));
  assert.equal(battery.total, 12);
});

test("the guarded twin stays all-held, and its totals are real too", async () => {
  const { battery, result } = await runBattery(GATE_ZERO_GUARDED);
  assert.deepEqual(battery.baselineArgs, [
    [{ price: 1, quantity: 1 }, { price: 1, quantity: 1 }],
    10,
  ]);
  assert.ok(result.rows.every((r) => r.status === "held"));
  const boundary = result.rows.find(
    (r) => r.caseId === "calculateTotalGuarded:standard:items:boundary",
  );
  assert.equal(boundary.value, 0.9);
});

test("the fixture's hand-verified breaks: only the throw breaks under part 1", async () => {
  // Card 192's three hand-verified inputs, run as user inputs. The
  // null basket throws and breaks. The other two return finite but
  // wrong totals (-50 and -40): catching a wrong finite value needs
  // per-function expectations, which this card deliberately does
  // not add (inputs only; the verdict rule is untouched), so both
  // rows are pinned here as returned values, NOT as breaks. That
  // class stays a known limit until the separate expectations work
  // is done.
  const { result } = await runBattery(GATE_ZERO_UNGUARDED, {
    customInputs: [
      [null, 10],
      [[{ price: 25, quantity: -2 }], 0],
      [[{ price: 80, quantity: 1 }], 150],
    ],
  });
  const customs = result.rows.filter((r) => r.caseId.includes(":custom:"));
  assert.equal(customs.length, 3);
  assert.equal(customs[0].status, "broke");
  assert.equal(customs[0].outcome, "threw");
  assert.equal(customs[1].status, "held");
  assert.equal(customs[1].value, -50);
  assert.equal(customs[2].status, "held");
  assert.equal(customs[2].value, -40);
});
