// TypeScript support tests. Run with: npm test
//
// The TypeScript adapter (src/language/typescript.js) parses with
// the TypeScript grammar, strips the type syntax with offsets
// preserved (src/parser/typescript.js), and runs every engine
// stage over the stripped text through the JavaScript modules.
// These tests pin the three halves of that: the stripping itself,
// the adapter's discovery / screen / extract behaviour on real
// TypeScript shapes, and a full scan and PR check run through the
// adapter end to end.

import { test } from "node:test";
import assert from "node:assert/strict";

import { stripTypes, parseTypeScript, functionParseErrorTypeScript } from "../src/parser/typescript.js";
import { parseJavaScript, PARSE_ERROR_REASON } from "../src/parser/parse.js";
import { typescriptAdapter, classifyTypeScriptPath } from "../src/language/typescript.js";
import { javascriptAdapter } from "../src/language/javascript.js";
import { extractAssumptions } from "../src/extractor/extract.js";
import { scanTree } from "../src/scan/scan.js";
import { findChangedFunctions, changedFilesBetween } from "../src/pr/changed.js";
import { checkChangedFunctions } from "../src/pr/check.js";

const FAST = { timeoutMs: 400 };

// ---------------------------------------------------------------------------
// Stripping: offsets, and the constructs it removes
// ---------------------------------------------------------------------------

test("stripTypes preserves length and newline positions, and passes JavaScript through unchanged", () => {
  const js = "function add(a, b) {\n  return a + b;\n}\n";
  assert.equal(stripTypes(js), js);
  const ts =
    "interface Box {\n  value: number;\n}\n" +
    "export function unbox(box: Box): number {\n  return box.value;\n}\n";
  const stripped = stripTypes(ts);
  assert.equal(stripped.length, ts.length);
  for (let i = 0; i < ts.length; i += 1) {
    assert.equal(stripped[i] === "\n", ts[i] === "\n", `newline position ${i}`);
  }
  assert.ok(!stripped.includes("interface"));
  assert.ok(!stripped.includes(": Box"));
  assert.ok(stripped.includes("function unbox(box"));
  // The stripped text is plain JavaScript the existing parser reads cleanly.
  assert.equal(parseJavaScript(stripped).rootNode.hasError, false);
});

test("stripTypes removes annotations, generics, casts, assertions and type-only declarations", () => {
  const cases = [
    // [source, fragments that must survive, fragments that must not]
    ["const add = (a: number, b: number): number => a + b;",
      ["const add = (a", "=> a + b;"], [": number"]],
    ["function pick<T>(items: T[], i: number): T { return items[i]; }",
      ["function pick", "return items[i];"], ["<T>", ": T"]],
    ["const x = paginate<number>([1], 1); const m = new Map<string, number>();",
      ["paginate", "([1], 1)", "new Map"], ["<number>", "<string, number>"]],
    ["function g(user: { name?: string }): string { return user.name!.toUpperCase(); }",
      ["user.name .toUpperCase()"], ["!", ": string"]],
    ["function f(v: unknown): string { return v as string; }",
      ["return v", ";"], ["as string"]],
    ["const cfg = { a: 1 } satisfies Record<string, number>;",
      ["const cfg = { a: 1 }"], ["satisfies"]],
    ["type Id = number | string; interface U { id: Id } function h(id: Id): Id { return id; }",
      ["function h(id", "return id;"], ["type Id", "interface"]],
    ["import type { Foo } from './foo'; import { bar } from './bar'; function use(f: Foo) { return bar(f); }",
      ["import { bar } from './bar';", "bar(f)"], ["import type"]],
    ["export type { Foo }; export function keep(n: number): number { return n; }",
      ["export function keep(n"], ["export type"]],
    ["function over(a: string): string; function over(a: any) { return a; }",
      ["{ return a; }"], [": string;"]],
    ["declare function ext(a: string): void; function local(a: number): number { return a; }",
      ["function local(a"], ["declare function"]],
    ["function assertOk(x: unknown): asserts x is string { if (!x) throw new Error('x'); }",
      ["function assertOk(x", "throw new Error('x')"], ["asserts"]],
    ["function withThis(this: Window, a: number): number { return a; }",
      ["function withThis(", "return a;"], ["this"]],
  ];
  for (const [source, kept, removed] of cases) {
    const stripped = stripTypes(source);
    assert.equal(stripped.length, source.length, source);
    for (const fragment of kept) assert.ok(stripped.includes(fragment), `${source} -> ${stripped}`);
    for (const fragment of removed) assert.ok(!stripped.includes(fragment), `${source} -> ${stripped}`);
    assert.equal(parseJavaScript(stripped).rootNode.hasError, false, stripped);
  }
});

test("stripTypes unwraps classes: abstract, implements, parameter properties, definite fields", () => {
  const source =
    "abstract class Base implements Shape {\n" +
    "  private count: number = 0;\n" +
    "  protected readonly label!: string;\n" +
    "  constructor(private scale: number) {}\n" +
    "  abstract area(): number;\n" +
    "  get size(): number { return this.count; }\n" +
    "}\n";
  const stripped = stripTypes(source);
  assert.equal(stripped.length, source.length);
  assert.ok(stripped.includes("class Base"));
  assert.ok(!stripped.includes("abstract"));
  assert.ok(!stripped.includes("implements"));
  assert.ok(!stripped.includes("private"));
  assert.ok(!stripped.includes("readonly"));
  assert.ok(!stripped.includes(": number"));
  assert.ok(!stripped.includes("label!"));
  assert.ok(stripped.includes("count"));
  assert.ok(stripped.includes("= 0;"));
  assert.ok(stripped.includes("constructor("));
  assert.ok(stripped.includes("scale"));
  assert.ok(stripped.includes("get size()"));
  assert.equal(parseJavaScript(stripped).rootNode.hasError, false, stripped);
});

test("stripTypes leaves enums as written, and the JavaScript parse of one fails rather than guessing", () => {
  // The recorded gap: an enum carries runtime meaning a blank
  // cannot reproduce, so stripping does not touch it, and the
  // JavaScript parse of the stripped text reports the error the
  // parse-error policy turns functions away on.
  const source = "enum Colour { Red, Green } function pick(c: Colour): number { return c; }";
  const stripped = stripTypes(source);
  assert.ok(stripped.includes("enum Colour"));
  assert.equal(parseJavaScript(stripped).rootNode.hasError, true);
});

test("the TypeScript grammar loads and parses under the installed tree-sitter runtime", () => {
  // tree-sitter-typescript 0.23.2 declares a peer range of
  // tree-sitter ^0.21.0 while the repo installs tree-sitter 0.25,
  // and the committed .npmrc resolves that mismatch with legacy
  // peer resolution. This test is the evidence that route rests
  // on: the grammar loads into the installed runtime and parses
  // typed code, interfaces and generics included, with no error
  // nodes. If a future grammar or runtime change breaks that,
  // this test fails before the mismatch can be waved through.
  const source = "interface Box<T> { value: T }\nfunction unbox(box: Box<number>): number { return box.value; }\n";
  const tree = parseTypeScript(source);
  assert.equal(tree.rootNode.type, "program");
  assert.equal(tree.rootNode.hasError, false);
});

test("the TypeScript parse-error check mirrors the JavaScript one", () => {
  assert.equal(functionParseErrorTypeScript("function add(a: number, b: number): number { return a + b; }"), null);
  assert.equal(functionParseErrorTypeScript("function broken(a: number): number { return a + ; }"), PARSE_ERROR_REASON);
  assert.equal(functionParseErrorTypeScript("const x: number = 1;"), null);
  assert.equal(parseTypeScript("function add(a: number): number { return a; }").rootNode.hasError, false);
});

// ---------------------------------------------------------------------------
// The adapter: classification, discovery, screen, extract
// ---------------------------------------------------------------------------

test("TypeScript path classification mirrors the JavaScript categories", () => {
  assert.deepEqual(classifyTypeScriptPath("src/a.ts"), { inScope: true, category: null });
  assert.deepEqual(classifyTypeScriptPath("src/a.mts"), { inScope: true, category: null });
  assert.deepEqual(classifyTypeScriptPath("src/a.cts"), { inScope: true, category: null });
  assert.equal(classifyTypeScriptPath("src/a.tsx").inScope, false);
  assert.equal(classifyTypeScriptPath("src/a.js").category, "not TypeScript");
  assert.equal(classifyTypeScriptPath("node_modules/x/a.ts").category, "dependency code");
  assert.equal(classifyTypeScriptPath("src/a.test.ts").category, "test file (out of v1 scan scope)");
  assert.equal(classifyTypeScriptPath("dist/a.ts").category, "generated/vendored");
  assert.equal(classifyTypeScriptPath("src/a.min.ts").category, "minified");
  assert.deepEqual(typescriptAdapter.extensions, [".ts", ".mts", ".cts"]);
});

const MODULE =
  "interface User {\n  name?: string;\n  address?: { postcode: string };\n}\n" +
  "/**\n * Returns the mean of a list of scores.\n * Returns 0 for an empty list.\n */\n" +
  "export function meanScore(scores: number[]): number {\n" +
  "  const total = scores.reduce((sum: number, n: number) => sum + n, 0);\n" +
  "  return total / scores.length;\n" +
  "}\n" +
  "export function stamp(): number {\n  return Date.now();\n}\n" +
  "export function getPostcode(user: User): string | undefined {\n  return user.address.postcode;\n}\n";

test("discovery finds TypeScript functions with their own line numbers, exported and classified", () => {
  const found = typescriptAdapter.discoverInSource("src/scores.ts", MODULE, { includeSource: true });
  assert.deepEqual(found.functions.map((f) => f.name), ["meanScore", "stamp", "getPostcode"]);
  // Line numbers are the TypeScript file's: meanScore's definition
  // (its export statement) is line 9 of MODULE as written above.
  assert.equal(found.functions[0].line, 9);
  assert.equal(found.functions[0].exported, true);
  assert.equal(found.functions[0].eligible, true);
  // The recorded source is the stripped text the scan will run:
  // no type syntax survives in it, and it is the function's own.
  assert.ok(!found.functions[0].source.includes(": number"));
  assert.ok(found.functions[0].source.startsWith("function meanScore"));
  const stamp = found.functions.find((f) => f.name === "stamp");
  assert.equal(stamp.eligible, false);
  assert.ok(typeof stamp.reason === "string" && stamp.reason.length > 0);
});

test("tree discovery reconciles, and skips other languages under their category", () => {
  const tree = [
    { path: "src/scores.ts", source: MODULE },
    { path: "src/util.js", source: "function add(a, b) { return a + b; }\n" },
    { path: "README.md", source: "# notes\n" },
  ];
  const discovery = typescriptAdapter.discoverInTree(tree, { includeSource: true });
  assert.equal(discovery.reconciliation.ok, true);
  assert.equal(discovery.filesScanned, 1);
  assert.deepEqual(discovery.skippedByCategory, { "not TypeScript": 2 });
  assert.equal(discovery.functions.length, 3);
  assert.equal(discovery.eligible.length, 2);
});

test("screen and extract read a TypeScript function the way they read its stripped text", () => {
  const tsSource = "function getPostcode(user: { address?: { postcode: string } }): string | undefined { return user.address.postcode; }";
  assert.deepEqual(
    typescriptAdapter.screen(tsSource),
    javascriptAdapter.screen("function getPostcode(user) { return user.address.postcode; }"));
  const extraction = typescriptAdapter.extract(tsSource);
  assert.equal(extraction.testable, true);
  assert.equal(extraction.functionName, "getPostcode");
  assert.deepEqual(extraction.assumptions.map((a) => a.inputClass), ["missing-address"]);
  // A screened-out TypeScript function is turned away with the
  // screen's own reason, unchanged.
  const impure = typescriptAdapter.extract("function stamp(): number { return Date.now(); }");
  assert.equal(impure.testable, false);
});

test("for untyped sources the TypeScript adapter agrees with the JavaScript adapter stage by stage", () => {
  const sources = [
    "function add(a, b) { return a + b; }",
    "function firstItem(list) { return list[0]; }",
  ];
  for (const source of sources) {
    assert.deepEqual(typescriptAdapter.screen(source), javascriptAdapter.screen(source), source);
    assert.deepEqual(typescriptAdapter.extract(source), javascriptAdapter.extract(source), source);
    assert.deepEqual(typescriptAdapter.extract(source), extractAssumptions(source), source);
  }
});

test("extraction sees the runtime shape of TypeScript-only constructs", () => {
  // getPostcode's parameter is typed with an optional nested
  // object and its return as a union with undefined: at runtime
  // the body is an unchecked two-level read, and the extractor
  // lists for the TypeScript source exactly the assumption it
  // lists for the JavaScript spelling of the same code.
  const tsSource =
    "function getPostcode(user: { address?: { postcode: string } }): string | undefined {\n  return user.address.postcode;\n}";
  const jsSource =
    "function getPostcode(user) {\n  return user.address.postcode;\n}";
  const viaTs = typescriptAdapter.extract(tsSource);
  const viaJs = javascriptAdapter.extract(jsSource);
  assert.equal(viaTs.testable, true);
  assert.deepEqual(
    viaTs.assumptions.map((a) => a.inputClass),
    viaJs.assumptions.map((a) => a.inputClass));
  assert.deepEqual(viaTs.assumptions.map((a) => a.inputClass), ["missing-address"]);
  // greetName's non-null assertion is the same story one level
  // down: stripping leaves the unchecked member read it is at
  // runtime, and extraction agrees with the JavaScript spelling
  // entry for entry (here, no entry: a one-level read followed by
  // a method call is a shape the rule pack does not list, in
  // either language).
  const greetTs =
    "function greetName(user: { name?: string }): string {\n  return user.name!.toUpperCase();\n}";
  const greetJs =
    "function greetName(user) {\n  return user.name.toUpperCase();\n}";
  assert.deepEqual(
    typescriptAdapter.extract(greetTs).assumptions.map((a) => a.inputClass),
    javascriptAdapter.extract(greetJs).assumptions.map((a) => a.inputClass));
});

// ---------------------------------------------------------------------------
// Execution, scan and PR check through the adapter
// ---------------------------------------------------------------------------

test("execution runs the stripped function in the existing sandbox", async () => {
  const source = "function clampScore(value: number, min: number, max: number): number {\n  return Math.min(Math.max(value, min), max);\n}";
  const result = await typescriptAdapter.execute(source, [
    { id: "case-1", assumption: "in range", args: [5, 0, 10] },
    { id: "case-2", assumption: "above range", args: [50, 0, 10] },
  ], FAST);
  assert.equal(result.rejected, false);
  assert.deepEqual(result.rows.map((r) => r.status), ["held", "held"]);
  assert.equal(result.rows[0].output, "5");
  assert.equal(result.rows[1].output, "10");
});

test("a scan through the TypeScript adapter scans a TypeScript tree end to end", async () => {
  const cart =
    "/**\n * Returns the sum of a list of prices.\n * Returns 0 for an empty list.\n */\n" +
    "export function sumPrices(prices: number[]): number {\n" +
    "  return prices.reduce((sum: number, n: number) => sum + n);\n" +
    "}\n";
  const tree = [
    { path: "src/scores.ts", source: MODULE },
    { path: "src/cart.ts", source: cart },
    { path: "src/util.js", source: "function add(a, b) { return a + b; }\n" },
  ];
  const scan = await scanTree(tree, { repo: "example/demo", sha: "abc123", runner: FAST, adapter: typescriptAdapter });
  assert.equal(scan.state, "complete");
  assert.equal(scan.counts.discovered, 4);
  assert.equal(scan.counts.eligible, 3);
  assert.equal(scan.counts.scanned, 3);
  assert.equal(scan.reconciliation.ok, true);
  // sumPrices reduces with no initial value, so the battery's
  // empty-list case throws and the assumption does not hold.
  const sum = scan.scanned.find((f) => f.name === "sumPrices");
  assert.ok(sum.summary.assumptionsBroke >= 1, JSON.stringify(sum.summary));
  assert.ok(scan.summaryLine.includes("tested against"));
});

test("a PR check through the TypeScript adapter judges changed TypeScript functions", async () => {
  const base = [{
    path: "src/demo.ts",
    source: "export function keep(x: number): number { return x; }\n",
  }];
  const head = [{
    path: "src/demo.ts",
    source: "export function keep(x: number): number { return x; }\n" +
      "export function firstItem(list: number[]): number { return list[0]; }\n",
  }];
  const info = findChangedFunctions({
    baseFiles: base, headFiles: head,
    changedFiles: changedFilesBetween(base, head),
  });
  assert.deepEqual(info.changed.map((f) => f.name), ["firstItem"]);
  const result = await checkChangedFunctions(
    { changed: info.changed, notChanged: info.notChanged, headFiles: head },
    { runner: FAST, adapter: typescriptAdapter });
  assert.equal(result.outcome, "failure");
  assert.equal(result.checked.length, 1);
  assert.equal(result.reconciliation.ok, true);
});
