// Tests for the shared tree-sitter front end (src/parser/parse.js):
// the code view and comment view the engine's three former
// hand-written scanners now share, and the parse-error turn-away
// policy (a function whose subtree contains an ERROR node is turned
// away, never extracted from).

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildCodeView,
  collectConstructs,
  prepareSource,
  stripComments,
  functionParseError,
  PARSE_ERROR_REASON,
} from "../src/parser/parse.js";
import { extractAssumptions } from "../src/extractor/extract.js";
import { discoverInSource } from "../src/discovery/discover.js";

test("code view blanks comments, string contents, template text and regex patterns", () => {
  const source =
    "// fetch( in a comment\n" +
    "function demo(a) { return a + 'fetch(' + `text ${a} more` + /fetch(/g; }\n";
  const view = buildCodeView(source);
  assert.equal(view.length, source.length);
  assert.ok(!view.includes("in a comment"));
  assert.ok(!view.includes("fetch("));
  // Code, delimiters and the template interpolation survive.
  assert.ok(view.includes("function demo(a)"));
  assert.ok(view.includes("${a}"));
  assert.ok(view.includes("/      /g"));
});

test("code view keeps division as code and preserves offsets", () => {
  const source = "function half(a) { return a / 2; }";
  const view = buildCodeView(source);
  assert.equal(view, source);
  assert.equal(view.indexOf("/ 2"), source.indexOf("/ 2"));
});

test("comment view replaces each comment with one space and keeps the rest verbatim", () => {
  const source =
    "const s = 'not // a comment'; // real\n" +
    "/* block */ function f(a) { return a; }";
  const view = stripComments(source);
  assert.ok(view.includes("'not // a comment'"));
  assert.ok(!view.includes("real"));
  assert.ok(!view.includes("block"));
  assert.ok(view.includes("\n"));
  assert.ok(view.includes("function f(a) { return a; }"));
});

test("comment view lets a screened construct split by a comment still read as one", () => {
  // The purity screen relies on this: function /* note */ *gen is a
  // generator, and the comment must collapse to whitespace.
  const view = stripComments("function /* note */ *gen() { yield 1; }");
  assert.ok(/\bfunction\s+\*/.test(view));
});

test("functionParseError turns away broken functions and passes clean ones", () => {
  assert.equal(functionParseError("function add(a, b) { return a / b; }"), null);
  assert.equal(functionParseError("const f = (a) => a * 2;"), null);
  assert.equal(
    functionParseError("function broken(a { return a; }"),
    PARSE_ERROR_REASON,
  );
  assert.equal(
    functionParseError("function ok(a) { function inner( { return 1; } return a; }"),
    PARSE_ERROR_REASON,
  );
});

test("the extractor turns away a function whose subtree has an ERROR node", () => {
  const result = extractAssumptions("function broken(a) { return a + ; }");
  assert.equal(result.testable, false);
  assert.equal(result.rejectionCode, "parse-error");
  assert.equal(result.rejectionReason, PARSE_ERROR_REASON);
  assert.deepEqual(result.assumptions, []);
});

test("discovery turns away a function whose subtree has an ERROR node", () => {
  const { functions } = discoverInSource(
    "broken.js",
    "export function broken(a) { return a + ; }\n",
  );
  assert.equal(functions.length, 1);
  assert.equal(functions[0].eligible, false);
  assert.equal(functions[0].reason, PARSE_ERROR_REASON);
});

test("collectConstructs lists calls with their callee and argument shapes", () => {
  const { calls } = collectConstructs(
    "function f(xs) { return JSON.parse(JSON.stringify(xs)).sort(); }",
  );
  const byName = calls.map((call) => call.calleeName);
  assert.deepEqual(byName, ["parse", "stringify", "sort"]);
  const parse = calls[0];
  assert.equal(parse.calleeObject, "JSON");
  assert.equal(parse.argCalleeObjects[0], "JSON");
  assert.equal(parse.argCalleeNames[0], "stringify");
  const sort = calls[2];
  assert.equal(sort.argCount, 0);
  assert.equal(sort.calleeObject, "JSON.parse(JSON.stringify(xs))");
});

test("collectConstructs lists binaries with operand shapes and operator positions", () => {
  const source = "function f(a, b) { return a / b.length + (a % 4 === 0 ? 1 : 2); }";
  const { binaries } = collectConstructs(source);
  const division = binaries.find((binary) => binary.operator === "/");
  assert.equal(division.rightType, "member_expression");
  assert.equal(division.rightText, "b.length");
  assert.equal(source[division.operatorIndex], "/");
  const comparison = binaries.find((binary) => binary.operator === "===");
  assert.equal(comparison.leftOperator, "%");
  assert.equal(comparison.leftRightText, "4");
  assert.equal(comparison.rightText, "0");
});

test("collectConstructs does not read literal or comment text as constructs", () => {
  const { calls, binaries } = collectConstructs(
    "function f(a) { const s = 'x.sort() and a / b'; /* y.filter(Boolean) */ return a; }",
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(binaries, []);
});

test("collectConstructs reads a call's parent shape", () => {
  const { calls } = collectConstructs(
    "function f(d, xs) { return d.getMonth() + 1 + xs.split(',').length; }",
  );
  const month = calls.find((call) => call.calleeName === "getMonth");
  assert.equal(month.parentOperator, "+");
  assert.equal(month.parentSide, "left");
  assert.equal(month.parentSiblingText, "1");
  const split = calls.find((call) => call.calleeName === "split");
  assert.equal(split.parentProperty, "length");
});

test("collectConstructs lists assignments with their operators and operand shapes", () => {
  const { assignments } = collectConstructs(
    "function f(counts, value) { counts[value] = (counts[value] || 0) + 1; counts.total += 1; }",
  );
  assert.equal(assignments.length, 2);
  const count = assignments[0];
  assert.equal(count.operator, "=");
  assert.equal(count.leftType, "subscript_expression");
  assert.equal(count.leftObjectText, "counts");
  assert.equal(count.leftIndexText, "value");
  assert.equal(assignments[1].operator, "+=");
});

test("collectConstructs lists subscripts, member chains, loops and object spreads", () => {
  const source =
    "function f(user, a, b) { const merged = { ...a, ...b }; " +
    "for (let i = 0; i < a.length; i++) { b[i] = user.address.city; } return merged; }";
  const { subscripts, chains, loops, objects } = collectConstructs(source);
  assert.ok(subscripts.some((subscript) =>
    subscript.objectText === "b" && subscript.indexText === "i"));
  const chain = chains.find((candidate) => candidate.parts.length === 3);
  assert.deepEqual(chain.parts, ["user", "address", "city"]);
  assert.deepEqual(chain.seps, [".", "."]);
  assert.equal(chain.followedByCall, false);
  const loop = loops.find((candidate) => candidate.kind === "for");
  assert.equal(loop.declaredName, "i");
  assert.equal(loop.declaredKind, "let");
  assert.equal(loop.initValueText, "0");
  assert.equal(loop.conditionOperator, "<");
  assert.equal(loop.conditionRightText, "a.length");
  const spread = objects.find((candidate) => candidate.spreadTypes.length === 2);
  assert.deepEqual(spread.spreadTexts, ["a", "b"]);
  assert.equal(spread.childCount, 2);
});

test("prepareSource keys function shapes by start and lists scan candidates in order", () => {
  const source =
    "function isOdd(n) { return n % 2 === 1; }\n" +
    "const isEven = (n) => n % 2 === 0;\n" +
    "register(\n  function handler(n) { return n % 2 === 1; }\n);\n";
  const prepared = prepareSource(source);
  assert.equal(prepared.view, buildCodeView(source));
  assert.deepEqual(
    prepared.candidates.map((start) => prepared.shapes.get(start)?.name),
    ["isOdd", "isEven", "handler"],
  );
  const binding = prepared.shapes.get(prepared.candidates[1]);
  assert.equal(binding.kind, "binding");
  assert.deepEqual(binding.params, ["n"]);
  // One parse serves every query: the constructs of the prepared
  // source are the ones collectConstructs returns for it.
  assert.deepEqual(prepared.constructs.calls, collectConstructs(source).calls);
});

test("discovery still classifies a clean function as before", () => {
  const { functions } = discoverInSource(
    "clean.js",
    "export function add(a, b) { return a + b; }\n",
  );
  assert.equal(functions.length, 1);
  assert.equal(functions[0].name, "add");
  assert.equal(functions[0].eligible, true);
});
