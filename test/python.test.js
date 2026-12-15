// Python discovery and purity screen tests. Run with: npm test
//
// The Python stages (src/parser/python.js, src/runner/
// purity-python.js, src/discovery/python.js) find Python
// functions on the Python parse tree and screen them for purity,
// mirroring the JavaScript stages' shapes and accounting. These
// tests pin the parser's comment handling and parse-error policy,
// the screen's rules (including the places a parse-tree screen
// answers differently from a text screen: comments and string
// contents are never read as code), discovery's eligibility
// classification (module state, receiver mutation, input
// mutation, with the locked Python benchmark corpus's three
// input-mutating functions as fixtures), and the tree walk's
// accounting.

import { test } from "node:test";
import assert from "node:assert/strict";

import { parsePython, stripPythonComments, functionParseErrorPython } from "../src/parser/python.js";
import { PARSE_ERROR_REASON } from "../src/parser/parse.js";
import { analysePythonSource, checkPythonPurity } from "../src/runner/purity-python.js";
import {
  classifyPythonPath,
  discoverPythonInSource,
  discoverPythonInTree,
} from "../src/discovery/python.js";
import {
  PYTHON_EXTENSIONS,
  pythonAdapter,
  screenPython,
} from "../src/language/python.js";
import { adapterForFile, adapterForId, registeredAdapters } from "../src/language/adapter.js";

// ---------------------------------------------------------------------------
// Parser: comments, parse errors
// ---------------------------------------------------------------------------

test("stripPythonComments replaces each comment with a space and leaves string contents alone", () => {
  const source = 'def f():  # greeting\n    return "a#b"  # tail\n';
  const stripped = stripPythonComments(source);
  assert.ok(!stripped.includes("greeting"));
  assert.ok(!stripped.includes("tail"));
  assert.ok(stripped.includes('"a#b"'), "a # inside a string is not a comment");
  assert.ok(stripped.includes("def f():"));
  assert.equal(parsePython(stripped).rootNode.hasError, false);
  assert.equal(stripPythonComments("def f():\n    return 1\n"), "def f():\n    return 1\n");
});

test("functionParseErrorPython turns a broken def away and passes a clean one", () => {
  assert.equal(functionParseErrorPython("def broken(:\n    return 1\n"), PARSE_ERROR_REASON);
  assert.equal(functionParseErrorPython("def fine(x):\n    return x\n"), null);
  assert.equal(functionParseErrorPython(""), null);
});

// ---------------------------------------------------------------------------
// Screen: shapes
// ---------------------------------------------------------------------------

test("analysePythonSource reads def, decorated def, bound lambda and bare lambda shapes", () => {
  assert.deepEqual(analysePythonSource("def add(a, b):\n    return a + b\n"), {
    ok: true,
    name: "add",
    kind: "declaration",
  });
  assert.deepEqual(analysePythonSource("@cache\ndef add(a, b):\n    return a + b\n"), {
    ok: true,
    name: "add",
    kind: "declaration",
  });
  assert.deepEqual(analysePythonSource("double = lambda x: x * 2\n"), {
    ok: true,
    name: "double",
    kind: "bound",
  });
  assert.deepEqual(analysePythonSource("lambda x: x * 2\n"), {
    ok: true,
    name: "fn",
    kind: "expression",
  });
  assert.equal(analysePythonSource("x = 1\n").ok, false);
  assert.equal(analysePythonSource("x = 1\n").code, "unsupported-shape");
  assert.equal(analysePythonSource("").code, "empty-source");
});

// ---------------------------------------------------------------------------
// Screen: rules
// ---------------------------------------------------------------------------

test("checkPythonPurity passes a plain pure function and a bound lambda", () => {
  const clean = checkPythonPurity("def add(a, b):\n    return a + b\n");
  assert.equal(clean.ok, true);
  assert.equal(clean.name, "add");
  assert.equal(clean.kind, "declaration");
  const bound = checkPythonPurity("double = lambda x: x * 2\n");
  assert.equal(bound.ok, true);
  assert.equal(bound.kind, "bound");
});

test("checkPythonPurity turns away async defs and generators", () => {
  const asyncDef = checkPythonPurity("async def fetch(x):\n    return x\n");
  assert.equal(asyncDef.ok, false);
  assert.equal(asyncDef.code, "async-function");
  const generator = checkPythonPurity("def gen(x):\n    yield x\n");
  assert.equal(generator.ok, false);
  assert.equal(generator.code, "generator-function");
  // A nested generator still hands back a generator when the
  // outer function returns it, so the blunt subtree rule applies.
  const nested = checkPythonPurity("def outer():\n    def inner():\n        yield 1\n    return inner\n");
  assert.equal(nested.ok, false);
  assert.equal(nested.code, "generator-function");
});

test("checkPythonPurity turns away the covered constructs, each under its rule code", () => {
  const cases = [
    ["def f(x):\n    import os\n    return x\n", "loads-code"],
    ["def f(x):\n    return eval(x)\n", "dynamic-code"],
    ["def f(x):\n    print(x)\n    return x\n", "writes-output"],
    ["def f():\n    return input()\n", "reads-input"],
    ["def f(x):\n    return open(x).read()\n", "touches-filesystem"],
    ["def f(x):\n    return random.random() * x\n", "uses-randomness"],
    ["def f(x):\n    return time.time() + x\n", "reads-the-clock"],
    ["def f(x):\n    return datetime.datetime.now()\n", "reads-the-clock"],
    ["def f(x):\n    time.sleep(1)\n    return x\n", "uses-timers"],
    ["def f(x):\n    return os.environ['HOME']\n", "reads-the-environment"],
    ["def f(x):\n    return sys.argv\n", "reads-the-environment"],
    ["def f(x):\n    global TOTAL\n    TOTAL = x\n", "touches-shared-state"],
    ["def f(x):\n    return x.__class__\n", "climbs-prototype-chain"],
    ["def f(x):\n    return socket.socket()\n", "uses-network"],
  ];
  for (const [source, code] of cases) {
    const verdict = checkPythonPurity(source);
    assert.equal(verdict.ok, false, source);
    assert.equal(verdict.code, code, source);
  }
});

test("checkPythonPurity allows pure os.path members and never reads comments or strings as code", () => {
  const pathJoin = checkPythonPurity("def f(p):\n    return os.path.join(p, 'x')\n");
  assert.equal(pathJoin.ok, true);
  const removed = checkPythonPurity("def f(p):\n    os.remove(p)\n");
  assert.equal(removed.ok, false);
  assert.equal(removed.code, "touches-filesystem");
  // The parse-tree screen reads constructs, not text: a comment
  // or a string that mentions a covered construct is not one.
  const commented = checkPythonPurity("def f():\n    # print('hi')\n    return 1\n");
  assert.equal(commented.ok, true);
  const stringy = checkPythonPurity('def f():\n    return "print(1)"\n');
  assert.equal(stringy.ok, true);
});

// ---------------------------------------------------------------------------
// Path classification
// ---------------------------------------------------------------------------

test("classifyPythonPath sorts paths into the shared buckets with Python conventions", () => {
  assert.equal(classifyPythonPath("src/app.py"), null);
  assert.equal(classifyPythonPath("node_modules/pkg/x.py"), "dependency code");
  assert.equal(classifyPythonPath(".venv/lib/python3.12/site-packages/x.py"), "dependency code");
  assert.equal(classifyPythonPath("lib/site-packages/x.py"), "dependency code");
  assert.equal(classifyPythonPath("src/__pycache__/app.py"), "not source");
  assert.equal(classifyPythonPath("dist/app.py"), "generated/vendored");
  assert.equal(classifyPythonPath("tests/test_app.py"), "test file (out of v1 scan scope)");
  assert.equal(classifyPythonPath("test_app.py"), "test file (out of v1 scan scope)");
  assert.equal(classifyPythonPath("app_test.py"), "test file (out of v1 scan scope)");
  assert.equal(classifyPythonPath("conftest.py"), "test file (out of v1 scan scope)");
  assert.equal(classifyPythonPath("src/app.js"), "not Python");
  assert.equal(classifyPythonPath("src/app.pyi"), "not Python");
  assert.equal(classifyPythonPath(""), "not source");
});

// ---------------------------------------------------------------------------
// Discovery in one source
// ---------------------------------------------------------------------------

test("discoverPythonInSource finds defs with kinds, lines and the public-name exported rule", () => {
  const source =
    "def add(a, b):\n    return a + b\n\n\ndef _helper(x):\n    return x\n";
  const found = discoverPythonInSource("src/maths.py", source);
  assert.equal(found.functions.length, 2);
  const [add, helper] = found.functions;
  assert.equal(add.name, "add");
  assert.equal(add.kind, "declaration");
  assert.equal(add.line, 1);
  assert.equal(add.exported, true);
  assert.equal(add.eligible, true);
  assert.equal(helper.name, "_helper");
  assert.equal(helper.line, 5);
  assert.equal(helper.exported, false);
});

test("discoverPythonInSource classifies the locked corpus's input-mutating shapes as ineligible", () => {
  // The three functions in the locked Python benchmark corpus
  // (~/workspace/blindmerge/benchmark/python) that mutate an
  // argument, in the corpus's own shapes: a mutating method call,
  // an append on a parameter, and an update on a parameter.
  const cases = [
    ["def sort_descending(numbers):\n    numbers.sort(reverse=True)\n    return numbers\n", "numbers"],
    ["def add_to_basket(basket, item):\n    basket.append(item)\n    return basket\n", "basket"],
    ["def merge_settings(base, overrides):\n    base.update(overrides)\n    return base\n", "base"],
    ["def f(cfg):\n    cfg.mode = 'x'\n    return cfg\n", "cfg"],
    ["def f(items):\n    items[0] = 1\n    return items\n", "items"],
    ["def f(items):\n    items += [1]\n    return items\n", "items"],
    ["def f(items):\n    copy = items\n    copy.append(1)\n    return items\n", "items"],
    ["def f(items):\n    del items[0]\n    return items\n", "items"],
  ];
  for (const [source, param] of cases) {
    const found = discoverPythonInSource("src/m.py", source);
    assert.equal(found.functions.length, 1, source);
    assert.equal(found.functions[0].eligible, false, source);
    assert.equal(found.functions[0].reason, `Mutates its input argument (${param})`, source);
  }
});

test("discoverPythonInSource keeps a nested def's own parameter shadowing straight", () => {
  const source =
    "def outer(items):\n    def inner(items):\n        items.append(1)\n        return items\n    return items\n";
  const found = discoverPythonInSource("src/m.py", source);
  const outer = found.functions.find((fn) => fn.name === "outer");
  const inner = found.functions.find((fn) => fn.name === "inner");
  assert.equal(outer.eligible, true);
  assert.equal(inner.eligible, false);
  assert.equal(inner.reason, "Mutates its input argument (items)");
  assert.equal(inner.exported, false);
});

test("discoverPythonInSource applies the module-state extension in both directions", () => {
  const read = discoverPythonInSource(
    "src/m.py",
    "CACHE = []\n\ndef f(x):\n    return CACHE[0] + x\n",
  );
  assert.equal(read.functions[0].eligible, false);
  assert.equal(
    read.functions[0].reason,
    "Reads module-level state (CACHE) that can change between calls",
  );
  const write = discoverPythonInSource(
    "src/m.py",
    "CACHE = []\n\ndef f(x):\n    CACHE.append(x)\n    return x\n",
  );
  assert.equal(write.functions[0].eligible, false);
  assert.equal(write.functions[0].reason, "Mutates module-level state (CACHE)");
  // A plain literal binding cannot change between calls, and an
  // imported name is a fixed definition: neither is state.
  const literal = discoverPythonInSource(
    "src/m.py",
    "LIMIT = 10\n\ndef f(x):\n    return min(x, LIMIT)\n",
  );
  assert.equal(literal.functions[0].eligible, true);
  const imported = discoverPythonInSource(
    "src/m.py",
    "import copy\n\ndef f(cfg):\n    return copy.deepcopy(cfg)\n",
  );
  assert.equal(imported.functions[0].eligible, true);
});

test("discoverPythonInSource separates receiver mutation from input mutation on methods", () => {
  const source =
    "class Basket:\n" +
    "    def total(self, prices):\n        return sum(prices)\n" +
    "    def add(self, item):\n        self.items.append(item)\n" +
    "    def clear_all(self, items):\n        items.clear()\n";
  const found = discoverPythonInSource("src/shop.py", source);
  assert.equal(found.functions.length, 3);
  const [total, add, clearAll] = found.functions;
  assert.equal(total.kind, "method");
  assert.equal(total.eligible, true);
  assert.equal(total.exported, true);
  assert.equal(add.eligible, false);
  assert.equal(add.reason, "Mutates the object it is called on (self), which is not one of its arguments");
  assert.equal(clearAll.eligible, false);
  assert.equal(clearAll.reason, "Mutates its input argument (items)");
});

test("discoverPythonInSource handles bound lambdas, anonymous lambdas and decorated defs", () => {
  const source =
    "@decorator\ndef wrapped(x):\n    return x\n\ndouble = lambda x: x * 2\n\ndef apply(xs):\n    return sorted(xs, key=lambda v: -v)\n";
  const found = discoverPythonInSource("src/m.py", source, { includeSource: true });
  assert.equal(found.functions.length, 3);
  const [wrapped, double, apply] = found.functions;
  assert.equal(wrapped.name, "wrapped");
  assert.equal(wrapped.line, 1);
  assert.ok(wrapped.source.startsWith("@decorator"));
  assert.equal(double.kind, "bound");
  assert.equal(double.eligible, true);
  assert.equal(apply.eligible, true);
  assert.equal(found.anonymousCallbacks, 1);
});

test("discoverPythonInSource surfaces screen refusals and parse errors as ineligibility", () => {
  const printed = discoverPythonInSource("src/m.py", "def f(x):\n    print(x)\n    return x\n");
  assert.equal(printed.functions[0].eligible, false);
  assert.equal(
    printed.functions[0].reason,
    "It writes output as it runs, which is a side effect BlindMerge cannot test on inputs alone.",
  );
  const broken = discoverPythonInSource("src/m.py", "def ok(x):\n    return x\n\ndef broken(:\n    pass\n");
  const okFn = broken.functions.find((fn) => fn.name === "ok");
  const brokenFn = broken.functions.find((fn) => fn.name === "broken");
  assert.equal(okFn.eligible, true);
  assert.equal(brokenFn.eligible, false);
  assert.equal(brokenFn.reason, PARSE_ERROR_REASON);
  const classified = discoverPythonInSource("tests/test_m.py", "def f(x):\n    return x\n");
  assert.equal(classified.classification, "test file (out of v1 scan scope)");
  assert.equal(classified.functions.length, 0);
});

// ---------------------------------------------------------------------------
// Discovery over a tree
// ---------------------------------------------------------------------------

test("discoverPythonInTree accounts for every file and function", () => {
  const result = discoverPythonInTree([
    { path: "src/a.py", source: "def ok(x):\n    return x\n\ndef bad(items):\n    items.append(1)\n    return items\n" },
    { path: "src/empty.py", source: "VALUE = 1\n" },
    { path: "tests/test_a.py", source: "def t(x):\n    return x\n" },
    { path: "node_modules/pkg/x.py", source: "def v(x):\n    return x\n" },
    { path: "src/c.js", source: "function c() { return 1; }\n" },
  ]);
  const { summary } = result;
  assert.equal(summary.filesSeen, 5);
  assert.equal(summary.filesScanned, 2);
  assert.equal(summary.filesSkipped, 3);
  assert.equal(summary.testFiles, 1);
  assert.equal(summary.dependencyFiles, 1);
  assert.equal(summary.functionsFound, 2);
  assert.equal(summary.eligible, 1);
  assert.equal(summary.ineligible, 1);
  assert.equal(summary.filesSeen, summary.filesScanned + summary.filesSkipped);
  assert.equal(summary.functionsFound, summary.eligible + summary.ineligible);
  assert.equal(result.functions[0].name, "ok");
  assert.equal(result.ineligible[0].name, "bad");
});

// ---------------------------------------------------------------------------
// Language stage surface
// ---------------------------------------------------------------------------

test("the Python stages are exported in adapter shape, and the adapter is registered", () => {
  assert.deepEqual(PYTHON_EXTENSIONS, [".py"]);
  assert.equal(screenPython, checkPythonPurity);
  // Registration landed as its own change (card 203) once every
  // stage existed: adapterForFile claims .py files for Python.
  assert.equal(adapterForFile("src/app.py"), pythonAdapter);
  assert.equal(adapterForId("python"), pythonAdapter);
  assert.deepEqual(
    registeredAdapters().map((adapter) => adapter.id),
    ["javascript", "typescript", "python", "csharp", "java"],
  );
});
