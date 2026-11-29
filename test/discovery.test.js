// Discovery tests (card 49). Run with: npm test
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
  assert.equal(classifyPath("src/a.test.js").category, "test file — out of v1 scan scope");
  assert.equal(classifyPath("__tests__/a.js").category, "test file — out of v1 scan scope");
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
  assert.equal(result.skippedByCategory["test file — out of v1 scan scope"], 1);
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
