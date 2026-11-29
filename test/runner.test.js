// Runner and wall tests. Run with: npm test
//
// Every behaviour in card 33's done criteria has a test here: sandbox
// execution, isolation, hard time and memory limits landing as failed
// rows, plain-language rejection of non-pure functions, the live wall
// rows, and the permitted summary phrasing only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runSingle, runCases } from "../src/runner/sandbox.js";
import { checkPurity } from "../src/runner/purity.js";
import { renderWall, renderRow, summaryLine } from "../src/wall/render.js";

const ADD = "function add(a, b) { return a + b; }";

test("a pure function executes inside the sandbox against supplied inputs", async () => {
  const result = await runCases(ADD, [
    { id: "adds", assumption: "Assumes two numbers add up", args: [2, 3], expected: 5 },
    { id: "adds-neg", assumption: "Assumes negatives add up", args: [-4, 1], expected: -3 },
  ]);
  assert.equal(result.rejected, false);
  assert.equal(result.functionName, "add");
  assert.deepEqual(result.rows.map((r) => r.status), ["held", "held"]);
  assert.deepEqual(result.summary, { inputs: 2, assumptionsTested: 2, assumptionsHeld: 2 });
});

test("arrow and bound-expression sources run too", async () => {
  const row = await runSingle("const shout = (word) => word.toUpperCase();", ["hi"]);
  assert.equal(row.status, "held");
  assert.equal(row.output, '"HI"');
});

test("undefined, NaN and nested values survive the trip through the sandbox", async () => {
  const row = await runSingle(
    "function probe(x) { return { nothing: undefined, notANumber: x / 0 * 0, list: [1, undefined] }; }",
    [5],
  );
  assert.equal(row.status, "held");
  assert.equal(row.value.nothing, undefined);
  assert.ok(Number.isNaN(row.value.notANumber));
  assert.deepEqual(row.value.list, [1, undefined]);
});

test("a throwing call and a mismatched expectation land as broke rows", async () => {
  const result = await runCases(
    "function half(x) { if (x === null) { throw new TypeError('x is missing'); } return x / 2; }",
    [
      { id: "throws", assumption: "Assumes x is never null", args: [null], expected: 0 },
      { id: "mismatch", assumption: "Assumes halving rounds down", args: [5], expected: 2 },
      { id: "fine", assumption: "Assumes even numbers halve evenly", args: [8], expected: 4 },
    ],
  );
  assert.deepEqual(result.rows.map((r) => r.status), ["broke", "broke", "held"]);
  assert.match(result.rows[0].output, /threw TypeError: x is missing/);
  assert.equal(result.rows[1].outcome, "unexpected-output");
  assert.equal(result.summary.assumptionsHeld, 1);
});

test("an assumption with one broke row does not count as held", async () => {
  const result = await runCases(ADD, [
    { id: "same", args: [1, 1], expected: 2 },
    { id: "same", args: [1, 1], expected: 3 },
    { id: "other", args: [0, 0], expected: 0 },
  ]);
  assert.deepEqual(result.summary, { inputs: 3, assumptionsTested: 2, assumptionsHeld: 1 });
});

test("sandbox isolation: evaluated code cannot reach the host realm", async () => {
  // Reaches for the host process through the prototype chain. Inside the
  // sandbox realm there is no host process to find.
  const probe = await runSingle(
    "function probe() { const f = ({}).constructor.constructor; return typeof f('return typeof process')(); }",
    [],
  );
  // The attempt must never reach the host process (typeof would be
  // "object" there). The layered defences stop it at one of three
  // points: the purity screen turns it away, the sandbox's
  // no-string-code rule blocks it, or it runs in the sandbox realm
  // and finds nothing there.
  assert.notEqual(probe.output, '"object"');
  assert.ok(["rejected", "broke", "held"].includes(probe.status));
  if (probe.status === "held") assert.equal(probe.output, '"undefined"');

  const globals = await runSingle(
    "function peek() { return [typeof process, typeof require, typeof globalThis.process]; }",
    [],
  );
  // The purity screen turns process/require/globalThis users away before
  // this can run; if it ever ran, the row must not report host objects.
  assert.ok(globals.status === "rejected" || globals.output === '["undefined","undefined","undefined"]');
});

test("sandbox isolation: mutating an argument does not touch the caller's object", async () => {
  const basket = { items: [1, 2] };
  const row = await runSingle(
    "function mutate(b) { b.items.push(99); b.extra = true; return b.items.length; }",
    [basket],
  );
  assert.equal(row.status, "held");
  assert.deepEqual(basket, { items: [1, 2] });
});

test("sandbox isolation: state set in one run is absent in the next", async () => {
  await runSingle("function set() { leakedMarker = 41; return leakedMarker; }", []);
  const peek = await runSingle("function peek() { return typeof leakedMarker; }", []);
  assert.equal(peek.output, '"undefined"');
});

test("a runaway function is killed at the hard time limit and reported as a failed row", async () => {
  const started = Date.now();
  const result = await runCases(
    "function spin(x) { while (true) { x += 1; } return x; }",
    [{ id: "spin", assumption: "Assumes the loop ends", args: [0] }],
    { timeoutMs: 300 },
  );
  const elapsed = Date.now() - started;
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].status, "broke");
  assert.equal(result.rows[0].outcome, "timed-out");
  assert.ok(elapsed < 5000, `runaway took too long to stop: ${elapsed}ms`);
  assert.equal(result.summary.assumptionsHeld, 0);
});

test("a function that never settles is stopped and reported, not waited on", async () => {
  const row = await runSingle(
    "function later(x) { return new Promise(() => {}); }",
    [1],
    { timeoutMs: 300 },
  );
  assert.equal(row.status, "broke");
});

test("a memory-hungry function is stopped at the hard memory limit as a failed row", async () => {
  const result = await runCases(
    "function hog() { const chunks = []; while (true) { chunks.push(new Array(100000).fill('x')); } return chunks.length; }",
    [{ id: "hog", assumption: "Assumes memory stays bounded", args: [] }],
    { timeoutMs: 8000, memoryLimitMb: 16 },
  );
  assert.equal(result.rows[0].status, "broke");
  assert.ok(
    result.rows[0].outcome === "limit-exceeded" || result.rows[0].outcome === "timed-out",
    `unexpected outcome: ${result.rows[0].outcome}`,
  );
});

const NON_PURE = [
  ["randomness", "function roll() { return Math.random(); }", /randomness/],
  ["wall clock", "function stamp() { return Date.now(); }", /current time/],
  ["network", "function load(u) { return fetch(u); }", /network/],
  ["page access", "function title() { return document.title; }", /page or browser/],
  ["loading code", "function read(p) { const fs = require('fs'); return fs.readFileSync(p, 'utf8'); }", /outside itself/],
  ["writing output", "function say(x) { console.log(x); return x; }", /side effect/],
  ["timers", "function wait(x) { setTimeout(() => {}, 1); return x; }", /side effect/],
  ["dynamic code", "function build(x) { return eval(x); }", /builds code/],
  ["shared state", "function bump() { globalThis.count = 1; return 1; }", /state outside itself/],
];

for (const [label, source, reasonPattern] of NON_PURE) {
  test(`non-pure functions are turned away in plain language: ${label}`, async () => {
    const screen = checkPurity(source);
    assert.equal(screen.ok, false);
    assert.match(screen.reason, reasonPattern);

    const result = await runCases(source, [{ id: "x", args: [] }]);
    assert.equal(result.rejected, true);
    assert.equal(result.rejectionReason, screen.reason);
    assert.deepEqual(result.rows, []);
    assert.equal(result.summary.inputs, 0);
  });
}

test("an unsupported shape is turned away, not guessed at", async () => {
  const result = await runCases("const value = 42;", [{ id: "x", args: [] }]);
  assert.equal(result.rejected, true);
  assert.match(result.rejectionReason, /could not lift/);
});

test("the wall renders live rows with held and broke state", () => {
  const html = renderWall({
    functionName: "add",
    rejected: false,
    rows: [
      { caseId: "a", assumption: "Assumes positives add up", input: "add(2, 3)", status: "held", outcome: "returned", output: "5" },
      { caseId: "b", assumption: "Assumes null is a number", input: "add(null, 3)", status: "broke", outcome: "threw", output: "threw TypeError: no" },
    ],
    summary: { inputs: 2, assumptionsTested: 2, assumptionsHeld: 1 },
  });
  assert.match(html, /tested against 2 inputs, 1 assumptions held\./);
  assert.match(html, /class="tile held"/);
  assert.match(html, /class="tile broke"/);
  assert.match(html, /Didn&#39;t hold/);
  assert.match(html, /add\(null, 3\)/);
});

test("the wall shows a turned-away function with its reason, and no rows", () => {
  const html = renderWall({
    functionName: "roll",
    rejected: true,
    rejectionReason: "It uses randomness, so its result would change between runs.",
    rows: [],
    summary: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0 },
  });
  assert.match(html, /Couldn't be tested/);
  assert.match(html, /randomness/);
  assert.match(html, /Nothing was tested in this run\./);
});

test("wall output is escaped, never injected", () => {
  const html = renderRow({
    caseId: "x",
    assumption: "<script>alert(1)</script>",
    input: "fn('<b>')",
    status: "broke",
    outcome: "threw",
    output: "<img src=x>",
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img"));
  assert.match(html, /&lt;script&gt;/);
});

test("the summary builder emits the permitted phrasing and nothing stronger", () => {
  assert.equal(
    summaryLine({ inputs: 15, assumptionsTested: 15, assumptionsHeld: 12 }),
    "tested against 15 inputs, 12 assumptions held.",
  );
});

const BYPASS_SHAPES = [
  ["randomness, bracket with single quotes", "function f() { return Math['random'](); }"],
  ["randomness, bracket with double quotes", 'function f() { return Math["random"](); }'],
  ["randomness, bracket with backticks", "function f() { return Math[`random`](); }"],
  ["randomness, Math taken as a value", "function f() { const m = Math; return m.random(); }"],
  ["randomness, destructured from Math", "function f() { const { random } = Math; return random(); }"],
  ["wall clock, bracket access", "function f() { return Date['now'](); }"],
  ["wall clock, Date taken as a value", "function f() { const d = Date; return d.now(); }"],
  ["global object taken as a value", "function f() { const g = globalThis; return g['Date'].now(); }"],
  ["global object, bracket access", "function f() { return globalThis['fetch']('x'); }"],
  ["output, bracket call", "function f() { console['log'](1); return 1; }"],
  ["output, console taken as a value", "function f() { const c = console; c.log(1); return 1; }"],
  ["timers taken as a value", "function f() { const t = setTimeout; return typeof t; }"],
  ["network, bracket string key", "function f() { return this['fetch']; }"],
  ["dynamic code, eval taken as a value", "function f() { const e = eval; return e('1'); }"],
  ["dynamic code, Function taken as a value", "function f() { const F = Function; return F('return 1')(); }"],
  ["prototype climb, dot spelling", "function f() { return ({}).constructor; }"],
  ["prototype climb, bracket spelling", "function f() { return ({})['constructor']; }"],
];

for (const [label, source] of BYPASS_SHAPES) {
  test(`purity bypass shapes are turned away before execution: ${label}`, async () => {
    const screen = checkPurity(source);
    assert.equal(screen.ok, false, `${label} passed the screen`);
    const result = await runCases(source, [{ id: "x", args: [] }]);
    assert.equal(result.rejected, true);
    assert.deepEqual(result.rows, []);
  });
}

test("a name assembled at run time finds nothing in the realm to reach", async () => {
  // No whole covered name appears in these sources, so no text screen
  // can see the reach; the realm itself has been stripped instead.
  const random = await runSingle(
    "function f() { const g = this; return g['Ma' + 'th']['rand' + 'om'](); }",
    [],
  );
  assert.equal(random.status, "broke");
  assert.match(random.output, /not available inside the sandbox/);

  const reached = await runSingle(
    "function f() { const g = this; return [typeof g['Da' + 'te'], typeof g['con' + 'sole'], typeof g['WebAssem' + 'bly'], typeof g['setTime' + 'out']]; }",
    [],
  );
  assert.equal(reached.status, "held");
  assert.deepEqual(reached.value, ["undefined", "undefined", "undefined", "undefined"]);
});

test("pure Math members and constants still run", async () => {
  const row = await runSingle(
    "function f(x) { return Math.floor(x) + Math.max(1, 2) + Math.PI; }",
    [1.5],
  );
  assert.equal(row.status, "held");
  assert.equal(row.value, 1 + 2 + Math.PI);
});

test("pure Math members reached by a string-literal bracket key still run", async () => {
  const floored = await runSingle("function f(x) { return Math['floor'](x); }", [1.9]);
  assert.equal(floored.status, "held");
  assert.equal(floored.value, 1);

  const mixed = await runSingle(
    'function f(x) { return Math["max"](x, 2) + Math[`PI`]; }',
    [1],
  );
  assert.equal(mixed.status, "held");
  assert.equal(mixed.value, 2 + Math.PI);
});

test("destructuring only pure Math members still runs, in plain and aliased forms", async () => {
  const plain = await runSingle(
    "function f(x) { const { floor, max } = Math; return floor(x) + max(1, 2); }",
    [1.5],
  );
  assert.equal(plain.status, "held");
  assert.equal(plain.value, 3);

  const aliased = await runSingle(
    "function f(x) { const { floor: fl } = Math; return fl(x); }",
    [1.9],
  );
  assert.equal(aliased.status, "held");
  assert.equal(aliased.value, 1);
});

test("a destructuring that names a non-pure Math member is still turned away", () => {
  for (const source of [
    "function f() { const { floor, random } = Math; return floor(1) + random(); }",
    "function f() { const { random: roll } = Math; return roll(); }",
  ]) {
    const screen = checkPurity(source);
    assert.equal(screen.ok, false, `${source} passed the screen`);
    assert.equal(screen.code, "uses-randomness");
  }
});

test("Intl clock reads are turned away before execution, at two different times", async () => {
  // The Reviewer's repro: this source formatted the current moment
  // and landed held with two different values two seconds apart.
  const source =
    "function f() { return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(); }";
  const screen = checkPurity(source);
  assert.equal(screen.ok, false);
  assert.equal(screen.code, "reads-the-clock");

  const first = await runSingle(source, []);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const second = await runSingle(source, []);
  assert.equal(first.status, "rejected");
  assert.equal(second.status, "rejected");
});

test("other Intl uses are turned away too, and an assembled Intl name finds nothing in the realm", async () => {
  const numbered = checkPurity("function f(x) { return new Intl.NumberFormat('en-GB').format(x); }");
  assert.equal(numbered.ok, false);
  assert.equal(numbered.code, "reads-the-clock");

  // No whole Intl name appears here, so the screen cannot see the
  // reach; the realm strip is what closes it, and the row must land
  // broke, never held.
  const assembled = await runSingle(
    "function f() { const g = this; return new g['In' + 'tl'].DateTimeFormat('en-GB', { second: '2-digit' }).format(); }",
    [],
  );
  assert.equal(assembled.status, "broke");

  const probe = await runSingle(
    "function f() { const g = this; return typeof g['In' + 'tl']; }",
    [],
  );
  assert.equal(probe.status, "held");
  assert.equal(probe.output, '"undefined"');
});

const ASYNC_FORMS = [
  ["async declaration", "async function f(x) { return x; }"],
  ["const, async function", "const f = async function (x) { return x; };"],
  ["const, async arrow with parentheses", "const f = async (x) => x;"],
  ["const, async arrow, single parameter", "const f = async x => x;"],
  ["let, async function", "let f = async function (x) { return x; };"],
  ["let, async arrow with parentheses", "let f = async (x) => x;"],
  ["let, async arrow, single parameter", "let f = async x => x;"],
  ["var, async function", "var f = async function (x) { return x; };"],
  ["var, async arrow with parentheses", "var f = async (x) => x;"],
  ["var, async arrow, single parameter", "var f = async x => x;"],
  ["bare async arrow", "async (x) => x"],
  ["parenthesised async arrow", "(async (x) => x)"],
  ["const, parenthesised async arrow", "const f = (async (x) => x + 1);"],
  ["const, double-parenthesised async arrow", "const f = ((async (x) => x));"],
  ["const, double-parenthesised async function", "const f = ((async function (x) { return x; }));"],
  ["let, parenthesised async function", "let f = (async function (x) { return x; });"],
  ["let, parenthesised async arrow, single parameter", "let f = (async x => x);"],
  ["var, parenthesised async arrow", "var f = (async (x) => x);"],
  ["var, double-parenthesised async arrow", "var f = ((async (x) => x));"],
  ["bare double-parenthesised async arrow", "((async (x) => x))"],
  ["const, comment inside the wrapping parens before async", "const f = (/*c*/ async (x) => x);"],
  ["const, comment inside the wrapping parens before an async function", "const f = (/*c*/ async function (x) { return x; });"],
  ["bare, comment inside the wrapping parens before async", "(/*c*/ async (x) => x)"],
];

for (const [label, source] of ASYNC_FORMS) {
  test(`async functions are turned away before execution: ${label}`, async () => {
    const screen = checkPurity(source);
    assert.equal(screen.ok, false, `${label} passed the screen`);
    assert.equal(screen.code, "async-function");
    const result = await runCases(source, [{ id: "x", args: [1] }]);
    assert.equal(result.rejected, true);
    assert.deepEqual(result.rows, []);
  });
}

test("a parameter named async is not mistaken for an async function", async () => {
  const row = await runSingle("const f = (async) => async + 1;", [41]);
  assert.equal(row.status, "held");
  assert.equal(row.value, 42);
});

test("a parenthesised plain function still runs", async () => {
  const row = await runSingle("const f = ((x) => x + 1);", [41]);
  assert.equal(row.status, "held");
  assert.equal(row.value, 42);
});

const GENERATOR_FORMS = [
  ["generator declaration", "function* f() { yield 1; }"],
  ["bound generator function", "const f = function* () { yield 1; };"],
  ["parenthesised bound generator function", "const f = (function* () { yield 1; });"],
  ["generator called inside the body", "function f() { function* g() { yield 1; } return g(); }"],
  ["bound generator, block comment between function and *", "const f = function /*c*/ *() { yield 1; };"],
  ["parenthesised generator, block comment between function and *", "(function /*c*/ *() { yield 1; })"],
  ["generator inside the body, block comment between function and *", "function f() { const g = function /*c*/ *() { yield 1; }; return g(); }"],
  ["generator, line comment between function and *", "function //c\n*() { yield 1; }"],
  ["bound generator, line comment between function and *", "const f = function //c\n*() { yield 1; };"],
];

for (const [label, source] of GENERATOR_FORMS) {
  test(`generator functions are turned away before execution: ${label}`, async () => {
    const screen = checkPurity(source);
    assert.equal(screen.ok, false, `${label} passed the screen`);
    assert.equal(screen.code, "generator-function");
    const result = await runCases(source, [{ id: "x", args: [] }]);
    assert.equal(result.rejected, true);
    assert.deepEqual(result.rows, []);
  });
}

const COMMENT_HIDDEN_FORMS = [
  ["randomness, comment between Math and the member", "function f() { return Math /*c*/ . random(); }", "uses-randomness"],
  ["randomness, comment before a bracket key", "function f() { return Math /*c*/ ['random'](); }", "uses-randomness"],
  ["loading code, comment inside module.exports", "function f() { return module /*c*/ . exports; }", "loads-code"],
  ["dynamic code, comment between eval and its argument", "function f() { return eval /*c*/ ('1'); }", "dynamic-code"],
  ["shared state, comment between the global object and a bracket key", "function f() { return globalThis /*c*/ ['x']; }", "touches-shared-state"],
];

for (const [label, source, code] of COMMENT_HIDDEN_FORMS) {
  test(`a comment cannot hide a screened construct: ${label}`, async () => {
    const screen = checkPurity(source);
    assert.equal(screen.ok, false, `${label} passed the screen`);
    assert.equal(screen.code, code);
    const result = await runCases(source, [{ id: "x", args: [] }]);
    assert.equal(result.rejected, true);
    assert.deepEqual(result.rows, []);
  });
}

const LINE_TERMINATORS = [
  ["carriage return", "\r"],
  ["line separator", "\u2028"],
  ["paragraph separator", "\u2029"],
];

for (const [label, terminator] of LINE_TERMINATORS) {
  test(`a line comment ends at a ${label}: a generator behind it is turned away`, async () => {
    // A line comment ends at every JavaScript line terminator, not
    // just \n. If the scanner stayed in the comment past the
    // terminator, the generator marker after it would leave the
    // screening view and the function would land held with {} while
    // its body never ran.
    for (const source of [
      `const f = function //c${terminator} *() { yield 1; };`,
      `function //c${terminator} *gen() { yield 1; }`,
    ]) {
      const screen = checkPurity(source);
      assert.equal(screen.ok, false, `${source} passed the screen`);
      assert.equal(screen.code, "generator-function");
      const result = await runCases(source, [{ id: "x", args: [] }]);
      assert.equal(result.rejected, true);
      assert.deepEqual(result.rows, []);
    }
  });

  test(`a line comment ends at a ${label}: a barred name behind it is turned away`, () => {
    const hidden = [
      [`function f() { //c${terminator} return Date.now(); }`, "reads-the-clock"],
      [`function f() { //c${terminator} return fetch('/x'); }`, "uses-network"],
    ];
    for (const [source, code] of hidden) {
      const screen = checkPurity(source);
      assert.equal(screen.ok, false, `${source} passed the screen`);
      assert.equal(screen.code, code);
    }
  });
}

test("a generator behind a carriage-return line comment in a CRLF pair is turned away", () => {
  const screen = checkPurity("const f = function //c\r\n *() { yield 1; };");
  assert.equal(screen.ok, false);
  assert.equal(screen.code, "generator-function");
});

const REGEX_AFTER_BRACE_FORMS = [
  ["the reported repro: generator after a regex holding /* following an if block",
    "function f() { if (true) {} /[/*]/.test('/'); const g = function* () { yield 1; }; return g(); }",
    "generator-function"],
  ["clock read after a regex holding /* following an if block",
    "function f() { if (true) {} /[/*]/.test('/'); return Date.now(); }",
    "reads-the-clock"],
  ["randomness after a regex holding /* following an if block",
    "function f() { if (true) {} /[/*]/.test('/'); return Math.random(); }",
    "uses-randomness"],
  ["clock read after a regex holding /* following a function body",
    "function f() { function h() {} /[/*]/.test('/'); return Date.now(); }",
    "reads-the-clock"],
  ["generator after a regex holding /* following a while block",
    "function f() { while (false) {} /[/*]/.test('x'); const g = function* () { yield 1; }; return 1; }",
    "generator-function"],
  ["network after a regex holding /* following a bare block",
    "function f() { { } /[/*]/.test('/'); return fetch('/x'); }",
    "uses-network"],
  ["clock read after a regex holding /* following a control parenthesis",
    "function f() { if (true) /[/*]/.test('/'); return Date.now(); }",
    "reads-the-clock"],
];

for (const [label, source, code] of REGEX_AFTER_BRACE_FORMS) {
  test(`a regex literal after a closing brace cannot hide a screened construct: ${label}`, async () => {
    // A regex can open a statement right after a block's closing
    // brace. If its opening slash is read as division, the scanner
    // stays in code mode, the /* inside the regex starts a phantom
    // block comment, and the code after it leaves the screening view.
    const screen = checkPurity(source);
    assert.equal(screen.ok, false, `${label} passed the screen`);
    assert.equal(screen.code, code);
    const result = await runCases(source, [{ id: "x", args: [] }]);
    assert.equal(result.rejected, true);
    assert.deepEqual(result.rows, []);
  });
}

test("a genuine division followed by a real block comment still has the comment stripped", async () => {
  // The other direction must keep working: where a slash really is
  // division, a block comment after it is a real comment, and a barred
  // construct inside that comment must not turn the function away.
  const cases = [
    ["function f() { const o = { v: 8 }; const x = o.v / 2; /* Date.now() */ return x; }", [], 4],
    ["function f() { const x = {} / 1; /* Date.now() fetch */ return 5; }", [], 5],
    ["function f(a, b) { const x = (a + b) / 2; /* eval('1') */ return x; }", [2, 4], 3],
  ];
  for (const [source, args, expected] of cases) {
    const screen = checkPurity(source);
    assert.equal(screen.ok, true, `${source} was turned away`);
    const row = await runSingle(source, args);
    assert.equal(row.status, "held");
    assert.equal(row.value, expected);
  }
});

test("a statement-initial regex after a block in a pure function still runs", async () => {
  const row = await runSingle(
    "function f(s) { if (true) {} /[/*]/.test(s); return 7; }",
    ["/"],
  );
  assert.equal(row.status, "held");
  assert.equal(row.value, 7);
});

test("a destructuring source that is a longer Math member expression is judged in full", () => {
  // The pure-destructuring removal must not consume the Math prefix of
  // Math.random and leave the rest unjudged: both the value form and
  // the call form are turned away under the randomness rule.
  for (const source of [
    "function f() { const { floor } = Math.random; return typeof floor; }",
    "function f() { const { floor } = Math.random(); return typeof floor; }",
    "function f() { const { floor } = Math['random']; return typeof floor; }",
  ]) {
    const screen = checkPurity(source);
    assert.equal(screen.ok, false, `${source} passed the screen`);
    assert.equal(screen.code, "uses-randomness");
  }
});

test("comment-like text inside a string literal does not start a comment", () => {
  // If the // or /* inside these strings started a comment, the clock
  // read after it on the same line would be swallowed from the
  // screening view and the function would pass the screen.
  for (const source of [
    'function f() { const s = "//"; return Date.now(); }',
    'function f() { const s = "/*"; return Date.now(); }',
    "function f() { const s = `//`; return Date.now(); }",
  ]) {
    const screen = checkPurity(source);
    assert.equal(screen.ok, false, `${source} passed the screen`);
    assert.equal(screen.code, "reads-the-clock");
  }
});

test("a string holding comment markers is returned exactly as written", async () => {
  const block = await runSingle("function f() { return '/* not a comment */'; }", []);
  assert.equal(block.status, "held");
  assert.equal(block.value, "/* not a comment */");

  const line = await runSingle('function f() { return "// not a comment"; }', []);
  assert.equal(line.status, "held");
  assert.equal(line.value, "// not a comment");

  const templated = await runSingle("function f(x) { return `/* ${x} */`; }", ["hi"]);
  assert.equal(templated.status, "held");
  assert.equal(templated.value, "/* hi */");
});

test("ordinary comments in a pure function change nothing", async () => {
  const row = await runSingle(
    "function add(a, /* first */ b) { // sum\n return a + b; }",
    [2, 3],
  );
  assert.equal(row.status, "held");
  assert.equal(row.value, 5);
});

test("a registered symbol keeps its identity across the boundary", async () => {
  const returned = await runSingle("function f() { return Symbol.for('k'); }", []);
  assert.equal(returned.status, "held");
  assert.equal(returned.output, "Symbol(k)");
  assert.ok(returned.value === Symbol.for("k"));

  const echoed = await runSingle("function id(x) { return x; }", [Symbol.for("a")]);
  assert.equal(echoed.status, "held");
  assert.ok(echoed.value === Symbol.for("a"));
});

test("a Symbol return lands as a held row, not an exception", async () => {
  const row = await runSingle("function f() { return Symbol('x'); }", []);
  assert.equal(row.status, "held");
  assert.equal(row.output, "Symbol(x)");
  assert.equal(typeof row.value, "symbol");
  assert.equal(String(row.value), "Symbol(x)");
});

test("one Symbol-returning case does not lose the rest of a run", async () => {
  const result = await runCases(
    "function f(x) { return x === 1 ? Symbol('x') : x * 2; }",
    [
      { id: "plain", args: [2], expected: 4 },
      { id: "symbol", args: [1] },
      { id: "after", args: [3], expected: 6 },
    ],
  );
  assert.equal(result.rows.length, 3);
  assert.deepEqual(result.rows.map((r) => r.status), ["held", "held", "held"]);
  assert.equal(result.rows[1].output, "Symbol(x)");
});

test("nested Symbols and a Symbol argument survive the trip", async () => {
  const nested = await runSingle("function f() { return { marker: Symbol('y') }; }", []);
  assert.equal(nested.status, "held");
  assert.equal(nested.output, '{"marker":Symbol(y)}');

  const echoed = await runSingle("function id(x) { return x; }", [Symbol("a")]);
  assert.equal(echoed.status, "held");
  assert.equal(echoed.output, "Symbol(a)");
});

test("a returned function renders as a placeholder, never the raw tagged wrapper", async () => {
  const direct = await runSingle("function f() { return function inner() { return 1; }; }", []);
  assert.equal(direct.status, "held");
  assert.equal(direct.output, "[function]");

  const nested = await runSingle("function f() { return { cb: () => 1 }; }", []);
  assert.equal(nested.status, "held");
  assert.equal(nested.output, '{"cb":[function]}');
});

test("a returned __proto__ key is held as data, not lost to the prototype", async () => {
  const row = await runSingle(
    "function f() { return { ['__pro' + 'to__']: 1, a: 2 }; }",
    [],
  );
  assert.equal(row.status, "held");
  assert.equal(row.output, '{"__proto__":1,"a":2}');
  assert.ok(Object.prototype.hasOwnProperty.call(row.value, "__proto__"));
  assert.equal(row.value["__proto__"], 1);
});

test("the blunt screen's known false positives stay on the rejection side", () => {
  // Owned trade-off, noted in purity.js: the screen matches identifier
  // text, so a parameter named like a covered global is turned away.
  // Softening this belongs to the later extractor work, not this gate.
  const screen = checkPurity("function f(location) { return location; }");
  assert.equal(screen.ok, false);
});

test("the language rule holds across every file this change adds", () => {
  const banned = ["prov" + "en", "corr" + "ect"].map((word) => new RegExp(`\\b${word}\\b`, "i"));
  const root = fileURLToPath(new URL("../", import.meta.url));
  const targets = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else targets.push(path);
    }
  };
  walk(join(root, "src"));
  walk(join(root, "test"));
  targets.push(join(root, "wall.html"));
  for (const target of targets) {
    const text = readFileSync(target, "utf8");
    for (const pattern of banned) {
      assert.ok(!pattern.test(text), `${target} breaks the language rule: ${pattern}`);
    }
  }
});
