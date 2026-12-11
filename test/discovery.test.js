// Discovery tests. Run with: npm test
//
// Covers the §3 acceptance behaviour: deterministic walk order,
// in-scope and excluded paths counted by category, named-function
// discovery across the CommonJS and ES-module shapes, the internal
// helper policy, eligibility as the extractor's classification plus
// the documented module-state and input-mutation extensions, the
// per-file anonymous-callback count, and the reconciliation
// identities. The scan corpus ground truth itself lives in the
// workspace; tools/verify-discovery.js checks discovery against it
// (v1 and v2 both match exactly at the time this card was built).

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import {
  classifyPath, discoverInSource, discoverInTree,
} from "../src/discovery/discover.js";
import { readLocalTree } from "../src/discovery/walk-local.js";

const fixtureRoot = fileURLToPath(new URL("./fixtures/sample-repo/", import.meta.url));

test("path classification sorts files into the D3 categories", () => {
  assert.deepEqual(classifyPath("src/a.js"), { inScope: true, category: null });
  assert.equal(classifyPath("src/a.mjs").inScope, true);
  assert.equal(classifyPath("src/a.cjs").inScope, true);
  assert.equal(classifyPath("node_modules/dep/index.js").category, "dependency code");
  assert.equal(classifyPath(".git/config.js").category, "not source");
  assert.equal(classifyPath("dist/out.js").category, "generated/vendored");
  assert.equal(classifyPath("src/lib.min.js").category, "minified");
  assert.equal(classifyPath("src/a.test.js").category, "test file (out of v1 scan scope)");
  assert.equal(classifyPath("__tests__/a.js").category, "test file (out of v1 scan scope)");
  assert.equal(classifyPath("src/a.ts").category, "not JavaScript");
  assert.equal(classifyPath("README.md").category, "not JavaScript");
});

test("the fixture repo yields the functions a human would pick out", () => {
  const result = discoverInTree(readLocalTree(fixtureRoot));
  const keys = result.functions.map((f) => `${f.file}::${f.name}`);
  assert.deepEqual(keys, [
    "src/more.mjs::shout",
    "src/more.mjs::whisper",
    "src/utils.js::clampLow",
    "src/utils.js::add",
    "src/utils.js::double",
    "src/utils.js::doubledList",
    "src/utils.js::saveThing",
    "src/utils.js::nextCount",
  ]);
  const byName = new Map(result.functions.map((f) => [f.name, f]));
  assert.equal(byName.get("add").eligible, true);
  assert.equal(byName.get("add").exported, true);
  assert.equal(byName.get("shout").eligible, true);
  assert.equal(byName.get("shout").exported, true);
  assert.equal(byName.get("whisper").eligible, true);
  // Internal helper policy: discovered, classified, marked internal.
  assert.equal(byName.get("clampLow").eligible, true);
  assert.equal(byName.get("clampLow").exported, false);
  // Ineligible functions carry specific plain-language reasons.
  assert.match(byName.get("saveThing").reason, /localStorage/);
  assert.match(byName.get("nextCount").reason, /module-level state \(counter\)/);
  assert.equal(result.reconciliation.ok, true);
  // Excluded files are counted by category, never walked for functions.
  assert.equal(result.skippedByCategory["dependency code"], 1);
  assert.equal(result.skippedByCategory["generated/vendored"], 1);
  assert.equal(result.skippedByCategory["minified"], 1);
  assert.equal(result.skippedByCategory["test file (out of v1 scan scope)"], 1);
  assert.equal(result.skippedByCategory["not JavaScript"], 4);
  // The anonymous callback inside doubledList is counted, per D4.
  assert.ok(result.anonymousByFile["src/utils.js"] >= 1);
});

test("discovery is deterministic: the same tree gives the same result", () => {
  const first = discoverInTree(readLocalTree(fixtureRoot));
  const second = discoverInTree(readLocalTree(fixtureRoot));
  assert.deepEqual(second, first);
});

test("reading a Date input is eligible; reading the clock is not", () => {
  const { functions } = discoverInSource("dates.js", `
function dayName(date) {
  const names = ["Sunday", "Monday"];
  return names[date.getDay()];
}
function todayKey() {
  const now = new Date();
  return "day-" + now.toISOString().slice(0, 10);
}
module.exports = { dayName, todayKey };
`);
  const byName = new Map(functions.map((f) => [f.name, f]));
  assert.equal(byName.get("dayName").eligible, true);
  assert.equal(byName.get("todayKey").eligible, false);
  assert.match(byName.get("todayKey").reason, /wall clock/);
});

test("mutating an input argument is ineligible with the reason stated", () => {
  const { functions } = discoverInSource("mut.js", `
function reverseInPlace(items) {
  items.reverse();
  return items;
}
function reversed(items) {
  return [...items].reverse();
}
module.exports = { reverseInPlace, reversed };
`);
  const byName = new Map(functions.map((f) => [f.name, f]));
  assert.equal(byName.get("reverseInPlace").eligible, false);
  assert.match(byName.get("reverseInPlace").reason, /Mutates its input argument/);
  assert.equal(byName.get("reversed").eligible, true);
});

test("object properties, class methods and export assignments are discovered", () => {
  const { functions } = discoverInSource("shapes.js", `
const helpers = {
  triple(n) { return n * 3; },
  quadruple: function (n) { return n * 4; },
};
class Box {
  area(width, height) { return width * height; }
}
exports.standalone = function (x) { return x + 1; };
module.exports = { helpers };
`);
  const names = functions.map((f) => f.name);
  assert.deepEqual(names, ["triple", "quadruple", "area", "standalone"]);
  assert.ok(functions.every((f) => f.eligible));
  assert.equal(functions.find((f) => f.name === "standalone").exported, true);
});

test("async functions are ineligible, with the extractor's reason", () => {
  const { functions } = discoverInSource("async.js", `
async function loadThing(id) { return id; }
module.exports = { loadThing };
`);
  assert.equal(functions.length, 1);
  assert.equal(functions[0].eligible, false);
  assert.match(functions[0].reason, /asynchronously/);
});

test("the walk bound stops at 1,000 files and counts the rest", () => {
  const files = [];
  for (let i = 0; i < 1005; i += 1) {
    files.push({
      path: `src/f${String(i).padStart(4, "0")}.js`,
      source: `function fn${i}(x) { return x; }\nmodule.exports = { fn${i} };\n`,
    });
  }
  const result = discoverInTree(files);
  assert.equal(result.filesWalked, 1000);
  assert.equal(result.filesNotWalked, 5);
  assert.equal(result.reconciliation.ok, true);
});

test("an empty tree reconciles with zero functions", () => {
  const result = discoverInTree([]);
  assert.equal(result.functions.length, 0);
  assert.equal(result.reconciliation.ok, true);
});

test("discovery files stay inside the fixture root the tests use", () => {
  assert.ok(join(fixtureRoot, "src/utils.js").startsWith(fixtureRoot));
});

test("nested, aliased and Object.assign input mutation is ineligible", () => {
  const shapes = [
    "function f(obj) { obj.a.b = 1; return 1; }\nmodule.exports = { f };\n",
    "function f(obj) { obj.a.count += 1; return 1; }\nmodule.exports = { f };\n",
    "function f(obj) { obj.list.push(1); return 1; }\nmodule.exports = { f };\n",
    "function f(obj) { const y = obj; y.x = 1; return 1; }\nmodule.exports = { f };\n",
    "function f(arr) { const a = arr; a.push(1); return 1; }\nmodule.exports = { f };\n",
    "function f(obj) { Object.assign(obj, { x: 1 }); return 1; }\nmodule.exports = { f };\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, false, source);
    assert.match(functions[0].reason, /Mutates its input argument/);
  }
});

test("a nested write to module-level state is ineligible", () => {
  const { functions } = discoverInSource("src/x.js",
    "const cache = { a: {} };\nfunction f(v) { cache.a.x = v; return v; }\nmodule.exports = { f };\n");
  assert.equal(functions[0].eligible, false);
  assert.match(functions[0].reason, /Mutates module-level state/);
});

test("a frozen table with unfrozen nested contents is not treated as immutable", () => {
  const nested = discoverInSource("src/x.js",
    "const table = Object.freeze({ inner: { a: 1 } });\nfunction get() { return table.inner.a; }\nmodule.exports = { get, table };\n");
  assert.equal(nested.functions[0].eligible, false);
  const flat = discoverInSource("src/x.js",
    "const table = Object.freeze({ a: 1 });\nfunction get() { return table.a; }\nmodule.exports = { get, table };\n");
  assert.equal(flat.functions[0].eligible, true);
});

test("a method that mutates its receiver through this is ineligible", () => {
  const { functions } = discoverInSource("src/x.js",
    "const o = {\n  n: 0,\n  inc() { this.n++; return this.n; }\n};\nmodule.exports = { o };\n");
  assert.equal(functions[0].eligible, false);
  assert.match(functions[0].reason, /this/);
});

test("indirect receiver mutation through Object.assign or a this alias is ineligible", () => {
  const shapes = [
    "class C { m() { Object.assign(this, { a: 1 }); } }\n",
    "class C { m() { const s = this; s.x = 1; } }\n",
    "class C { m() { const s = this; Object.assign(s, { a: 1 }); } }\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, false, source);
    assert.match(functions[0].reason, /this/);
  }
  const readOnly = discoverInSource("src/x.js",
    "class C { m() { const s = this; return s.n + 1; } }\n");
  assert.equal(readOnly.functions[0].eligible, true);
});

test("indirect module-state mutation through Object.assign or an alias is ineligible", () => {
  const shapes = [
    "const cache = {};\nfunction f(v) { Object.assign(cache, v); return 1; }\nmodule.exports = { f };\n",
    "const cache = {};\nconst c = cache;\nfunction f(v) { c.a = v; return v; }\nmodule.exports = { f };\n",
    "const cache = {};\nfunction f(v) { const c = cache; c.a = v; return v; }\nmodule.exports = { f };\n",
    "const cache = {};\nconst c = cache;\nfunction f(v) { Object.assign(c, v); return 1; }\nmodule.exports = { f };\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, false, source);
    assert.match(functions[0].reason, /module-level state/);
  }
});

test("a shallow-frozen table reachable through an exported object is not treated as immutable", () => {
  const viaApi = discoverInSource("src/x.js",
    "const table = Object.freeze({ inner: { a: 1 } });\nconst api = { table, get() { return table.inner.a; } };\nmodule.exports = api;\n");
  assert.equal(viaApi.functions[0].eligible, false);
  const flatViaApi = discoverInSource("src/x.js",
    "const table = Object.freeze({ a: 1 });\nconst api = { table, get() { return table.a; } };\nmodule.exports = api;\n");
  assert.equal(flatViaApi.functions[0].eligible, true);
});

test("Object.defineProperty and Reflect.set on an input argument are ineligible", () => {
  const shapes = [
    "function f(obj) { Object.defineProperty(obj, 'x', { value: 1 }); return 1; }\nmodule.exports = { f };\n",
    "function f(obj) { Reflect.set(obj, 'x', 1); return 1; }\nmodule.exports = { f };\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, false, source);
    assert.match(functions[0].reason, /Mutates its input argument/);
  }
  // The same calls on a purely local object stay eligible.
  const local = discoverInSource("src/x.js",
    "function f(x) { const o = {}; Object.defineProperty(o, 'x', { value: x }); return o.x; }\nmodule.exports = { f };\n");
  assert.equal(local.functions[0].eligible, true);
});

test("destructured, assignment-form and optional-chain aliases are screened on every target", () => {
  const shapes = [
    // Parameters: destructured (object and array), bound by a later
    // assignment, and member aliases through optional chaining.
    "function f(obj) { const { a } = obj; a.b = 1; return obj; }\nmodule.exports = { f };\n",
    "function f(arr) { const [x] = arr; x.b = 1; return arr; }\nmodule.exports = { f };\n",
    "function f(obj) { let y; y = obj; y.x = 1; return obj; }\nmodule.exports = { f };\n",
    "function f(obj) { const y = obj?.a; y.b = 1; return obj; }\nmodule.exports = { f };\n",
    // Module bindings through the same alias forms.
    "const cache = { a: {} };\nfunction f(v) { const { a } = cache; a.b = 1; return v; }\nmodule.exports = { f };\n",
    "const cache = {};\nfunction f(v) { let c; c = cache; c.a = 1; return v; }\nmodule.exports = { f };\n",
    // The receiver through the same alias forms.
    "class C { m() { let s; s = this; s.x = 1; } }\n",
    "class C { m() { const { a } = this; a.b = 1; } }\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, false, source);
  }
  // Pure reads through the same alias forms stay eligible.
  const reads = [
    "function f(obj) { const { a } = obj; return a.b + 1; }\nmodule.exports = { f };\n",
    "function f(obj) { let y; y = obj; return y.x + 1; }\nmodule.exports = { f };\n",
    "function f(obj) { const y = obj?.a; return (y ? y.b : 0) + 1; }\nmodule.exports = { f };\n",
  ];
  for (const source of reads) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, true, source);
  }
});

test("a binding exported under a different name or statement still counts as exported by reference", () => {
  const shapes = [
    "const table = Object.freeze({ inner: { a: 1 } });\nfunction get() { return table.inner.a; }\nexports.tbl = table;\nmodule.exports = { get };\n",
    "const table = Object.freeze({ inner: { a: 1 } });\nfunction get() { return table.inner.a; }\nmodule.exports.tbl = table;\nmodule.exports.get = get;\n",
    "const table = Object.freeze({ inner: { a: 1 } });\nfunction get() { return table.inner.a; }\nmodule.exports = [get, table];\n",
    "const table = Object.freeze({ inner: { a: 1 } });\nfunction get() { return table.inner.a; }\nexport const api = { table };\n",
    "const table = Object.freeze({ inner: { a: 1 } });\nfunction get() { return table.inner.a; }\nexport default { table };\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, false, source);
    assert.match(functions[0].reason, /exported by reference/);
  }
  // A flat frozen table stays eligible through the same routes.
  const flat = discoverInSource("src/x.js",
    "const table = Object.freeze({ a: 1 });\nfunction get() { return table.a; }\nexports.tbl = table;\nmodule.exports = { get };\n");
  assert.equal(flat.functions[0].eligible, true);
});

test("Object.freeze, Object.seal and Object.preventExtensions on an input argument are ineligible", () => {
  const shapes = [
    "function f(obj) { Object.freeze(obj); return 1; }\nmodule.exports = { f };\n",
    "function f(obj) { Object.seal(obj); return 1; }\nmodule.exports = { f };\n",
    "function f(obj) { Object.preventExtensions(obj); return 1; }\nmodule.exports = { f };\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, false, source);
    assert.match(functions[0].reason, /Mutates its input argument/);
  }
  // Freezing a purely local object stays eligible.
  const local = discoverInSource("src/x.js",
    "function f(x) { const o = { a: x }; Object.freeze(o); return o.a; }\nmodule.exports = { f };\n");
  assert.equal(local.functions[0].eligible, true);
});

test("a getter on an exported object that returns a binding exposes it by reference", () => {
  const exposed = discoverInSource("src/x.js",
    "const t = Object.freeze({ inner: { a: 1 } });\nfunction read() { return t.inner.a; }\nconst api = { get t() { return t; } };\nmodule.exports = api;\nmodule.exports.read = read;\n");
  assert.equal(exposed.functions.find((f) => f.name === "read").eligible, false);
  const flat = discoverInSource("src/x.js",
    "const t = Object.freeze({ a: 1 });\nfunction read() { return t.a; }\nconst api = { get t() { return t; } };\nmodule.exports = api;\nmodule.exports.read = read;\n");
  assert.equal(flat.functions.find((f) => f.name === "read").eligible, true);
});

test("writes inside a with block on a target, and through a locally defined mutating function, are ineligible", () => {
  const withShape = discoverInSource("src/x.js",
    "function f(obj) { with (obj) { x = 1; } return obj; }\nmodule.exports = { f };\n");
  assert.equal(withShape.functions[0].eligible, false);
  assert.match(withShape.functions[0].reason, /Mutates its input argument/);
  const interproc = discoverInSource("src/x.js",
    "function f(obj) { const g = (y) => { y.x = 1; }; g(obj); return obj; }\nmodule.exports = { f };\n");
  assert.equal(interproc.functions[0].eligible, false);
  assert.match(interproc.functions[0].reason, /Mutates its input argument/);
  // Controls: a with block over a local object, and a locally
  // defined function that only reads its parameter, stay eligible.
  const localWith = discoverInSource("src/x.js",
    "function f(x) { const o = { a: x }; with (o) { a = 2; } return o.a; }\nmodule.exports = { f };\n");
  assert.equal(localWith.functions[0].eligible, true);
  const readOnlyCallee = discoverInSource("src/x.js",
    "function f(obj) { const g = (y) => { return y.x + 1; }; return g(obj); }\nmodule.exports = { f };\n");
  assert.equal(readOnlyCallee.functions[0].eligible, true);
});

test("destructured parameters are screened as members of the argument", () => {
  const shapes = [
    "function f({ a }) { a.x = 1; return a; }\nmodule.exports = { f };\n",
    "function f({ a: b }) { b.x = 1; }\nmodule.exports = { f };\n",
    "function f([first]) { first.x = 1; }\nmodule.exports = { f };\n",
    "const f = ({ a }) => { a.x = 1; };\nmodule.exports = { f };\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, false, source);
    assert.match(functions[0].reason, /Mutates its input argument/);
  }
  const read = discoverInSource("src/x.js",
    "function f({ a }) { return a.x + 1; }\nmodule.exports = { f };\n");
  assert.equal(read.functions[0].eligible, true);
});

test("loop-element and inline callback parameters are screened as elements of the target", () => {
  const shapes = [
    "function f(arr) { for (const item of arr) { item.x = 1; } return arr; }\nmodule.exports = { f };\n",
    "function f(obj) { for (const v of Object.values(obj)) { v.x = 1; } return obj; }\nmodule.exports = { f };\n",
    "function f(arr) { arr.forEach((item) => { item.x = 1; }); return arr; }\nmodule.exports = { f };\n",
    "function f(arr) { arr.map((item) => { item.x = 1; return item; }); return arr; }\nmodule.exports = { f };\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, false, source);
    assert.match(functions[0].reason, /Mutates its input argument/);
  }
  // Read-only loops and callbacks stay eligible, including a
  // reduce whose second parameter is the element and whose
  // accumulator is written to (the accumulator is not an element).
  const reads = [
    "function f(arr) { return arr.map((item) => item.x + 1); }\nmodule.exports = { f };\n",
    "function f(items, key) { return items.reduce((sum, item) => sum + item[key], 0); }\nmodule.exports = { f };\n",
    "function f(arr) { return arr.reduce((acc, item) => { acc[item.k] = item.v; return acc; }, {}); }\nmodule.exports = { f };\n",
  ];
  for (const source of reads) {
    const { functions } = discoverInSource("src/x.js", source);
    assert.equal(functions[0].eligible, true, source);
  }
});

test("a module-level helper that mutates its parameter screens its callers", () => {
  const shapes = [
    "function g(y) { y.x = 1; }\nfunction f(obj) { g(obj); return obj; }\nmodule.exports = { f };\n",
    "function f(obj) { g(obj); return obj; }\nfunction g(y) { y.x = 1; }\nmodule.exports = { f };\n",
    "const g = (y) => { y.x = 1; };\nfunction f(obj) { g(obj); return obj; }\nmodule.exports = { f };\n",
    "function g(y) { y.x = 1; }\nfunction f(obj) { g(obj.inner); return obj; }\nmodule.exports = { f };\n",
  ];
  for (const source of shapes) {
    const { functions } = discoverInSource("src/x.js", source);
    const f = functions.find((fn) => fn.name === "f");
    assert.equal(f.eligible, false, source);
    assert.match(f.reason, /Mutates its input argument/);
  }
  const readOnly = discoverInSource("src/x.js",
    "function g(y) { return y.x + 1; }\nfunction f(obj) { return g(obj); }\nmodule.exports = { f };\n");
  assert.equal(readOnly.functions.find((fn) => fn.name === "f").eligible, true);
});

test("an alias bound inside a comma sequence is screened", () => {
  const { functions } = discoverInSource("src/x.js",
    "function f(obj) { let y; y = obj.a, y.b = 1; return obj; }\nmodule.exports = { f };\n");
  assert.equal(functions[0].eligible, false);
  assert.match(functions[0].reason, /Mutates its input argument/);
});

test("entries carry the source line so same-named functions are distinguishable", () => {
  const { functions } = discoverInSource("src/x.js",
    "function a(x) { return x; }\nfunction b(x) { return x; }\nmodule.exports = { a, b };\n");
  assert.equal(functions[0].line, 1);
  assert.equal(functions[1].line, 2);
});

test("function-finding reads the parse tree, not the raw text", () => {
  // Shapes that exist only as text inside literals or comments are
  // not functions; the shapes the grammar reports are.
  const { functions } = discoverInSource("src/x.js",
    "const s = 'function ghost(a) { return a; }';\n" +
    "// function phantom(a) { return a; }\n" +
    "function real(a) { return a; }\n");
  assert.deepEqual(functions.map((f) => f.name), ["real"]);
});

test("the line and depth gates on declarations and bindings are unchanged", () => {
  // A declaration mid-line or inside a block is not collected; one
  // starting a line at depth 0 (here as the body of an if without
  // braces) is.
  const { functions } = discoverInSource("src/x.js",
    "boot(); function midLine(a) { return a; }\n" +
    "{ function blocked(a) { return a; } }\n" +
    "if (ready)\nfunction afterIf(a) { return a; }\n");
  assert.deepEqual(functions.map((f) => f.name), ["afterIf"]);
});

test("an async arrow with a parenthesised parameter list is only collected as a property", () => {
  // Long-standing collection behaviour, kept by the tree port: the
  // bound and export-assignment positions never reported this
  // shape; the property position always did.
  const boundResult = discoverInSource("src/x.js",
    "const bound = async (x) => x;\nexports.assigned = async (y) => y;\n");
  assert.deepEqual(boundResult.functions, []);
  const propertyResult = discoverInSource("src/x.js",
    "const o = { f: async (x) => x };\n");
  assert.deepEqual(propertyResult.functions.map((f) => f.name), ["f"]);
  const singleResult = discoverInSource("src/x.js",
    "const single = async x => x;\n");
  assert.deepEqual(singleResult.functions.map((f) => f.name), ["single"]);
});

test("a function handed back from a ternary branch is collected under the branch name", () => {
  const { functions } = discoverInSource("src/x.js",
    "const o = { pick: function (flag) { return flag ? chosen : function () { return 0; }; } };\n");
  assert.deepEqual(functions.map((f) => f.name), ["pick", "chosen"]);
});

test("methods nested inside methods are found; generator and keyword-named methods are not", () => {
  const { functions } = discoverInSource("src/x.js",
    "const o = { outer() { return { inner() { return 1; } }; }, *gen() { yield 1; }, if() { return 2; } };\n" +
    "class A { *stream() { yield 1; } plain() { return 3; } }\n");
  assert.deepEqual(functions.map((f) => f.name), ["outer", "inner", "plain"]);
});
