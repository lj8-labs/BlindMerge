// The deterministic purity screen for Python: the Python half of
// src/runner/purity.js, with the same contract and the same rule
// codes where the concept matches. Fixed rules, same answer for
// the same source. Functions that use randomness, the clock,
// timers, the network, files, the environment, code loading,
// output writing, dynamic code, or shared state outside
// themselves are turned away with a plain-language reason and are
// never executed. Async functions and generator functions are
// turned away the same way, as are shapes the runner cannot lift
// out.
//
// One deliberate difference from the JavaScript screen, recorded
// here because Reviewer will ask: the JavaScript screen matches
// text patterns over a comment-normalised view of the source,
// because the constructs it covers are spellings. The Python
// screen reads the parse tree instead (src/parser/python.js), so
// it matches constructs: the text of a string literal or a
// comment is never read as code, and no comment normalisation is
// needed. The bluntness is the same in both: the screen errs
// towards rejection, tests the whole function subtree including
// nested definitions, and does not resolve what a name is bound
// to, so a pure function can be turned away for a parameter or a
// local that shares a covered module's name (a parameter called
// `time` whose `.time()` member is reached reads as the clock).
// What a name is bound to is discovery's question, not the
// screen's; the screen only judges the function's own text.
import { parsePython, walkPython } from "../parser/python.js";
// The parameter names a parameters (or lambda_parameters) node
// binds, in order. Shared in shape with discovery's reader of the
// same node; the screen needs only the names themselves, to know
// which identifiers the function binds for itself.
export function parameterNames(parameters) {
    const names = [];
    if (parameters === null)
        return names;
    for (const child of parameters.namedChildren) {
        if (child.type === "identifier") {
            names.push(child.text);
        }
        else if (child.type === "default_parameter") {
            const name = child.childForFieldName("name");
            if (name !== null)
                names.push(name.text);
        }
        else if (child.type === "typed_parameter" || child.type === "typed_default_parameter") {
            // The bound name is the first named child: an identifier, or
            // a splat pattern holding one.
            const first = child.namedChildren[0];
            if (first !== undefined) {
                if (first.type === "identifier")
                    names.push(first.text);
                else {
                    for (const inner of first.namedChildren) {
                        if (inner.type === "identifier")
                            names.push(inner.text);
                    }
                }
            }
        }
        else if (child.type === "list_splat_pattern" || child.type === "dictionary_splat_pattern") {
            for (const inner of child.namedChildren) {
                if (inner.type === "identifier")
                    names.push(inner.text);
            }
        }
    }
    return names;
}
function analysePythonInternal(source) {
    if (typeof source !== "string" || source.trim() === "") {
        return {
            shape: { ok: false, code: "empty-source", reason: "No function was supplied." },
            fn: null,
        };
    }
    const unsupported = {
        shape: {
            ok: false,
            code: "unsupported-shape",
            reason: "BlindMerge could not lift this function out to test it on its own yet.",
        },
        fn: null,
    };
    const tree = parsePython(source);
    for (const statement of tree.rootNode.namedChildren) {
        if (statement.type === "function_definition") {
            const name = statement.childForFieldName("name");
            if (name === null)
                return unsupported;
            return { shape: { ok: true, name: name.text, kind: "declaration" }, fn: statement };
        }
        if (statement.type === "decorated_definition") {
            const inner = statement.namedChildren.find((child) => child.type === "function_definition");
            if (inner === undefined)
                return unsupported;
            const name = inner.childForFieldName("name");
            if (name === null)
                return unsupported;
            return { shape: { ok: true, name: name.text, kind: "declaration" }, fn: inner };
        }
        if (statement.type === "expression_statement") {
            const inner = statement.namedChildren[0];
            if (inner === undefined)
                continue;
            if (inner.type === "lambda") {
                return { shape: { ok: true, name: "fn", kind: "expression" }, fn: inner };
            }
            if (inner.type === "assignment") {
                const left = inner.childForFieldName("left");
                const right = inner.childForFieldName("right");
                if (left !== null && right !== null && left.type === "identifier" && right.type === "lambda") {
                    return { shape: { ok: true, name: left.text, kind: "bound" }, fn: right };
                }
            }
        }
    }
    return unsupported;
}
// Reads the shape of a single Python function source: a def (kind
// "declaration"), a name bound to a lambda (kind "bound"), or a
// bare lambda (kind "expression", name "fn"). Anything else is an
// explicit unsupported-shape refusal, the same answer the
// JavaScript screen gives for a shape it cannot lift out.
export function analysePythonSource(source) {
    return analysePythonInternal(source).shape;
}
// ---------------------------------------------------------------------------
// Construct collection: one walk over the function's subtree.
// ---------------------------------------------------------------------------
// An attribute reach resolved to the plain name it is rooted at:
// os.path.join is the chain ["os", "path", "join"]. A reach rooted
// at a call, a subscript or any other expression has no plain
// root and is not recorded.
function attributeChain(node) {
    const parts = [];
    let current = node;
    while (current.type === "attribute") {
        const attribute = current.childForFieldName("attribute");
        const object = current.childForFieldName("object");
        if (attribute === null || object === null)
            return null;
        parts.unshift(attribute.text);
        current = object;
    }
    if (current.type !== "identifier")
        return null;
    return [current.text, ...parts];
}
// Member names that reach past a value into the machinery behind
// it: the mirror of the JavaScript screen's climbs-prototype-chain
// rule.
const DUNDER_MEMBERS = new Set([
    "__class__",
    "__dict__",
    "__globals__",
    "__code__",
    "__closure__",
    "__subclasses__",
    "__builtins__",
]);
// Module roots the screen covers as values in their own right
// (returned, passed as an argument, read as an operand), mapped to
// the rule each one belongs to. Attribute reaches rooted at these
// names are judged by the chain rules below; this set is only for
// the bare name used as a value.
const BARE_ROOT_RULES = new Map([
    ["random", "uses-randomness"],
    ["secrets", "uses-randomness"],
    ["uuid", "uses-randomness"],
    ["time", "reads-the-clock"],
    ["socket", "uses-network"],
    ["urllib", "uses-network"],
    ["requests", "uses-network"],
    ["ftplib", "uses-network"],
    ["smtplib", "uses-network"],
    ["http", "uses-network"],
    ["sys", "reads-the-environment"],
    ["io", "touches-filesystem"],
    ["pathlib", "touches-filesystem"],
]);
// Parent node types in which an identifier is being read as a
// value (as opposed to bound, or reached through).
const VALUE_PARENT_TYPES = new Set([
    "argument_list",
    "return_statement",
    "binary_operator",
    "boolean_operator",
    "comparison_operator",
    "parenthesized_expression",
    "conditional_expression",
    "unary_operator",
    "not_operator",
    "list",
    "set",
    "tuple",
]);
// Every name the function binds anywhere in its subtree:
// parameters of the function and of nested definitions, assignment
// and loop and with targets, walrus targets, and the names of
// nested definitions and classes. Used only to keep a bare covered
// name that the function itself binds (a local variable called
// `time`) from reading as the module of the same name.
function collectBoundNames(fn) {
    const bound = new Set();
    walkPython(fn, (node) => {
        if (node.type === "function_definition" || node.type === "lambda") {
            const params = node.childForFieldName("parameters");
            for (const name of parameterNames(params))
                bound.add(name);
            if (node.type === "function_definition") {
                const name = node.childForFieldName("name");
                if (name !== null && node !== fn)
                    bound.add(name.text);
            }
        }
        if (node.type === "class_definition") {
            const name = node.childForFieldName("name");
            if (name !== null)
                bound.add(name.text);
        }
        if (node.type === "assignment" || node.type === "augmented_assignment") {
            const left = node.childForFieldName("left");
            if (left !== null) {
                walkPython(left, (target) => {
                    if (target.type === "identifier" && target.parent !== null && target.parent.type !== "attribute") {
                        bound.add(target.text);
                    }
                });
            }
        }
        if (node.type === "for_statement") {
            const left = node.childForFieldName("left");
            if (left !== null) {
                walkPython(left, (target) => {
                    if (target.type === "identifier")
                        bound.add(target.text);
                });
            }
        }
        if (node.type === "named_expression") {
            const name = node.childForFieldName("name");
            if (name !== null)
                bound.add(name.text);
        }
    });
    return bound;
}
function collectFacts(fn) {
    const facts = {
        hasYield: false,
        hasImport: false,
        hasGlobalStatement: false,
        calledNames: new Set(),
        chains: [],
        dunderReach: false,
        bareRoots: new Set(),
    };
    const bound = collectBoundNames(fn);
    walkPython(fn, (node) => {
        if (node.type === "yield")
            facts.hasYield = true;
        if (node.type === "import_statement" || node.type === "import_from_statement")
            facts.hasImport = true;
        if (node.type === "global_statement")
            facts.hasGlobalStatement = true;
        if (node.type === "attribute") {
            const attribute = node.childForFieldName("attribute");
            if (attribute !== null && DUNDER_MEMBERS.has(attribute.text))
                facts.dunderReach = true;
            // Only the outermost attribute of a reach is recorded; its
            // chain names every member along it.
            const parent = node.parent;
            const isInner = parent !== null && parent.type === "attribute" && parent.childForFieldName("object") === node;
            if (!isInner) {
                const chain = attributeChain(node);
                if (chain !== null)
                    facts.chains.push(chain);
            }
        }
        if (node.type === "call") {
            const callee = node.childForFieldName("function");
            if (callee !== null && callee.type === "identifier")
                facts.calledNames.add(callee.text);
        }
        if (node.type === "identifier" && BARE_ROOT_RULES.has(node.text) && !bound.has(node.text)) {
            const parent = node.parent;
            if (parent !== null && VALUE_PARENT_TYPES.has(parent.type))
                facts.bareRoots.add(node.text);
            if (parent !== null && parent.type === "assignment" && parent.childForFieldName("right") === node) {
                facts.bareRoots.add(node.text);
            }
        }
    });
    return facts;
}
// ---------------------------------------------------------------------------
// Rules, in the order they are judged. The first hit is the answer,
// as in the JavaScript screen.
// ---------------------------------------------------------------------------
const RANDOM_ROOTS = new Set(["random", "secrets", "uuid"]);
const NETWORK_ROOTS = new Set(["socket", "urllib", "requests", "ftplib", "smtplib", "http"]);
const CLOCK_TIME_MEMBERS = new Set([
    "time",
    "monotonic",
    "perf_counter",
    "process_time",
    "thread_time",
    "localtime",
    "gmtime",
    "ctime",
    "strftime",
    "time_ns",
    "monotonic_ns",
    "perf_counter_ns",
    "process_time_ns",
    "thread_time_ns",
]);
const CLOCK_DATETIME_MEMBERS = new Set(["now", "today", "utcnow"]);
// os.path members that only reshape path strings: the mirror of
// the JavaScript screen's pure Math member allowance.
const PURE_OS_PATH_MEMBERS = new Set([
    "join",
    "split",
    "splitext",
    "basename",
    "dirname",
    "isabs",
    "normpath",
    "commonpath",
    "commonprefix",
]);
// os attributes that are plain string constants of the platform.
const OS_CONSTANTS = new Set([
    "sep",
    "linesep",
    "pathsep",
    "name",
    "curdir",
    "pardir",
    "extsep",
    "altsep",
    "devnull",
]);
function chainIsEnvironment(chain) {
    if (chain[0] === "sys")
        return true;
    if (chain[0] === "os" && chain.length >= 2) {
        return chain[1] === "environ" || chain[1] === "environb" || chain[1] === "getenv" || chain[1] === "getenvb";
    }
    return false;
}
function chainIsFilesystem(chain) {
    const root = chain[0];
    if (root === "io" || root === "pathlib")
        return true;
    if (root !== "os" || chain.length < 2)
        return false;
    if (chain[1] === "path") {
        if (chain.length === 2)
            return false;
        return !PURE_OS_PATH_MEMBERS.has(chain[2]);
    }
    if (chain.length === 2 && OS_CONSTANTS.has(chain[1]))
        return false;
    return true;
}
function refusal(code, reason) {
    return { ok: false, code, reason };
}
// Returns { ok: true, name, kind } or { ok: false, code, reason }:
// the same answer shape as checkPurity. Async defs are turned
// away (a coroutine result cannot be judged synchronously by the
// runner), and generator functions are turned away wherever a
// yield appears in the subtree (calling one hands back a
// generator without running the body, so a row for one would
// report a call as tested when nothing ran).
export function checkPythonPurity(source) {
    const { shape, fn } = analysePythonInternal(source);
    if (!shape.ok)
        return shape;
    if (fn === null)
        return shape;
    if (fn.type === "function_definition") {
        const isAsync = fn.children.some((child) => child.type === "async");
        if (isAsync) {
            return refusal("async-function", "It runs asynchronously, so its result cannot be tested on inputs alone yet.");
        }
    }
    const facts = collectFacts(fn);
    if (facts.hasYield) {
        return refusal("generator-function", "It is a generator, which hands back a list of values over time instead of returning one result, so it cannot be tested on inputs alone yet.");
    }
    const bareRule = (code) => {
        for (const root of facts.bareRoots) {
            if (BARE_ROOT_RULES.get(root) === code)
                return true;
        }
        return false;
    };
    if (facts.chains.some((chain) => RANDOM_ROOTS.has(chain[0])) ||
        bareRule("uses-randomness")) {
        return refusal("uses-randomness", "It uses randomness, so its result would change between runs.");
    }
    if (facts.chains.some((chain) => (chain[0] === "time" && chain.length >= 2 && CLOCK_TIME_MEMBERS.has(chain[1])) ||
        // datetime reaches come in two shapes: the class reached
        // directly (datetime.now(), date.today()) and through the
        // module (datetime.datetime.now()), so any member along
        // the chain counts.
        ((chain[0] === "datetime" || chain[0] === "date") &&
            chain.slice(1).some((member) => CLOCK_DATETIME_MEMBERS.has(member)))) ||
        bareRule("reads-the-clock")) {
        return refusal("reads-the-clock", "It reads the current time, so its result would change between runs.");
    }
    if (facts.chains.some((chain) => chain[0] === "time" && chain[1] === "sleep")) {
        return refusal("uses-timers", "It waits while it runs, which is a side effect BlindMerge cannot test on inputs alone.");
    }
    if (facts.chains.some((chain) => NETWORK_ROOTS.has(chain[0])) || bareRule("uses-network")) {
        return refusal("uses-network", "It reads or writes the network, so it cannot be tested on inputs alone.");
    }
    if (facts.chains.some(chainIsEnvironment) || bareRule("reads-the-environment")) {
        return refusal("reads-the-environment", "It reads the environment it runs in, so its result would change between runs.");
    }
    if (facts.calledNames.has("open") ||
        facts.chains.some(chainIsFilesystem) ||
        bareRule("touches-filesystem")) {
        return refusal("touches-filesystem", "It reads or writes files, so it cannot be tested on inputs alone.");
    }
    if (facts.hasImport) {
        return refusal("loads-code", "It reaches for code or the surrounding program outside itself, so it cannot be tested on inputs alone.");
    }
    if (facts.calledNames.has("eval") ||
        facts.calledNames.has("exec") ||
        facts.calledNames.has("compile") ||
        facts.calledNames.has("__import__")) {
        return refusal("dynamic-code", "It builds code while it runs, so what it does cannot be read from its inputs.");
    }
    if (facts.calledNames.has("print")) {
        return refusal("writes-output", "It writes output as it runs, which is a side effect BlindMerge cannot test on inputs alone.");
    }
    if (facts.calledNames.has("input")) {
        return refusal("reads-input", "It reads input while it runs, so its result is not decided by its arguments.");
    }
    if (facts.hasGlobalStatement || facts.calledNames.has("globals")) {
        return refusal("touches-shared-state", "It changes state outside itself, so it cannot be tested on inputs alone.");
    }
    if (facts.dunderReach) {
        return refusal("climbs-prototype-chain", "It reaches beyond its own values, so it cannot be tested on inputs alone.");
    }
    const kind = shape.kind;
    return { ok: true, name: shape.name, kind };
}
