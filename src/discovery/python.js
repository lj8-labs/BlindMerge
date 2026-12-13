// Discovery for Python: finds the functions in Python sources and
// decides which ones the rest of the engine can test, mirroring
// src/discovery/discover.js stage for stage so a Python repo and a
// JavaScript repo produce the same accounting shape.
//
//   - classifyPythonPath(path) sorts a repo-relative path into the
//     same buckets classifyPath uses (dependency code, test file,
//     and so on) with Python's conventions in place of JavaScript's.
//   - discoverPythonInSource(path, source) finds one file's
//     function candidates on the Python parse tree (src/parser/
//     python.js) and classifies each one: parse error, then the
//     Python purity screen (src/runner/purity-python.js), then the
//     module-state, receiver-mutation and input-mutation analysis
//     below, in the same order discover.js classifies.
//   - discoverPythonInTree(files) walks a whole repo tree with the
//     same full accounting (and the same reconciliation identities)
//     as discoverInTree.
//
// Decisions worth recording, because the Python answers differ
// from the JavaScript ones for language reasons:
//
//   - A candidate's own source needs no rebuilding. The
//     JavaScript discovery rebuilds a method's shorthand into a
//     declaration because the extractor reads declarations; a
//     Python def's text, sliced from the tree, parses as a
//     top-level def exactly as written, because its body is
//     indented relative to the def line and the slice preserves
//     that. The slice of a decorated def starts at its first
//     decorator.
//   - "Exported" has no export syntax to read in Python, so it
//     follows the name convention: a module-level function whose
//     name does not start with an underscore is the file's public
//     surface. A method is exported when its own name and its
//     class's name are both public.
//   - A bare assignment inside a function binds a local in
//     Python, global statement or not, so module-level state can
//     only be changed from inside a function by mutating a
//     module-bound object, never by rebinding its name. (A global
//     statement itself is turned away by the screen before this
//     analysis runs.) The module-state extension therefore covers
//     member writes and mutating calls on module bindings, and
//     reads of module bindings whose values can change.
//   - A module binding's value is read from its assignment: a
//     list, dict or set (literal, comprehension, or a list() /
//     dict() / set() call) can change; a plain literal (number,
//     string, boolean, None, a tuple of literals) cannot; anything
//     else is treated as able to change, because discovery cannot
//     see what the expression produces. Imported names and names
//     bound to definitions are fixed and never counted as state.
//   - The extractor classification that closes the JavaScript
//     classification (discover.js's step 4) joins this one when
//     the Python extractor rule pack lands (card 174); until then
//     the purity screen is the last testability gate, and the
//     header of src/language/python.js records the same.
//
// The analysis is blunt in the same places the JavaScript one is:
// aliases are followed through the whole body without regard to
// statement order, and a mutating call or member write is charged
// to the name it is rooted at as written.
import { parsePython, walkPython, functionParseErrorPython } from "../parser/python.js";
import { PARSE_ERROR_REASON } from "../parser/parse.js";
import { checkPythonPurity, parameterNames } from "../runner/purity-python.js";
import { MAX_FILES_WALKED } from "./discover.js";
export const PYTHON_EXTENSIONS = [".py"];
// ---------------------------------------------------------------------------
// Path classification
// ---------------------------------------------------------------------------
const DEPENDENCY_SEGMENTS = new Set(["node_modules", ".venv", "venv", "site-packages"]);
const NOT_SOURCE_SEGMENTS = new Set([".git", ".hg", ".svn", "__pycache__"]);
const GENERATED_SEGMENTS = new Set(["dist", "build", "vendor"]);
const TEST_SEGMENTS = new Set(["tests", "test"]);
// The Python mirror of classifyPath: dependency code first, then
// non-source directories, generated and vendored trees, test
// files (test_*.py, *_test.py, conftest.py, or anything under a
// tests directory), then the extension check. Returns null for an
// ordinary in-scope Python source file.
export function classifyPythonPath(path) {
    if (typeof path !== "string" || path === "")
        return "not source";
    const normalised = path.replace(/\\/g, "/");
    const segments = normalised.split("/").filter((segment) => segment !== "" && segment !== ".");
    const basename = segments.length > 0 ? segments[segments.length - 1] : normalised;
    if (segments.some((segment) => DEPENDENCY_SEGMENTS.has(segment)))
        return "dependency code";
    if (segments.some((segment) => NOT_SOURCE_SEGMENTS.has(segment)))
        return "not source";
    if (segments.some((segment) => GENERATED_SEGMENTS.has(segment)))
        return "generated/vendored";
    if (segments.some((segment) => TEST_SEGMENTS.has(segment)) ||
        basename === "conftest.py" ||
        (basename.startsWith("test_") && basename.endsWith(".py")) ||
        basename.endsWith("_test.py")) {
        return "test file (out of v1 scan scope)";
    }
    if (!basename.endsWith(".py"))
        return "not Python";
    return null;
}
const MUTABLE_VALUE_TYPES = new Set([
    "list",
    "dictionary",
    "set",
    "list_comprehension",
    "dictionary_comprehension",
    "set_comprehension",
]);
const LITERAL_TYPES = new Set(["integer", "float", "string", "true", "false", "none"]);
// Is this value expression a literal that cannot change between
// calls? Numbers (including negated ones), strings, booleans,
// None, and tuples built only of literals.
function isImmutableValue(node) {
    if (LITERAL_TYPES.has(node.type))
        return true;
    if (node.type === "unary_operator") {
        const operand = node.namedChildren[0];
        return operand !== undefined && (operand.type === "integer" || operand.type === "float");
    }
    if (node.type === "tuple") {
        return node.namedChildren.every((child) => isImmutableValue(child));
    }
    return false;
}
function bindingKindForValue(value) {
    if (MUTABLE_VALUE_TYPES.has(value.type))
        return { kind: "mutable", aliasOf: null };
    if (value.type === "call") {
        const callee = value.childForFieldName("function");
        if (callee !== null &&
            callee.type === "identifier" &&
            (callee.text === "list" || callee.text === "dict" || callee.text === "set")) {
            return { kind: "mutable", aliasOf: null };
        }
        return { kind: "other", aliasOf: null };
    }
    if (isImmutableValue(value))
        return { kind: "immutable", aliasOf: null };
    if (value.type === "identifier")
        return { kind: "other", aliasOf: value.text };
    return { kind: "other", aliasOf: null };
}
// The plain names an assignment's left side binds: the identifiers
// in a name or destructuring pattern. A member target (an
// attribute or a subscript) binds no name; the object it is rooted
// at is read, not bound.
export function collectTargetNames(node, out) {
    if (node.type === "identifier") {
        out.add(node.text);
        return;
    }
    if (node.type === "attribute" || node.type === "subscript")
        return;
    for (const child of node.namedChildren)
        collectTargetNames(child, out);
}
// The root name of an import statement's bound name: `import a.b`
// binds `a`; an aliased import binds its alias. In a from-import
// the module being imported from is not itself a bound name, so
// its dotted_name child is skipped.
function importedNames(statement, out) {
    const moduleName = statement.type === "import_from_statement" ? statement.childForFieldName("module_name") : null;
    for (const child of statement.namedChildren) {
        if (child === moduleName)
            continue;
        if (child.type === "dotted_name") {
            const first = child.namedChildren[0];
            if (first !== undefined)
                out.add(first.text);
        }
        else if (child.type === "aliased_import") {
            const name = child.childForFieldName("name");
            const alias = child.childForFieldName("alias");
            if (alias !== null)
                out.add(alias.text);
            else if (name !== null) {
                const first = name.namedChildren[0];
                if (first !== undefined)
                    out.add(first.text);
            }
        }
    }
}
// Every module-level binding in a parsed module, by name. Later
// bindings of the same name replace earlier ones, as they do when
// the module runs.
function collectModuleBindings(root) {
    const bindings = new Map();
    const record = (name, kind, aliasOf) => {
        bindings.set(name, { name, kind, aliasOf });
    };
    for (const statement of root.namedChildren) {
        if (statement.type === "import_statement" || statement.type === "import_from_statement") {
            const names = new Set();
            importedNames(statement, names);
            for (const name of names)
                record(name, "import", null);
        }
        else if (statement.type === "function_definition" || statement.type === "class_definition") {
            const name = statement.childForFieldName("name");
            if (name !== null)
                record(name.text, "definition", null);
        }
        else if (statement.type === "decorated_definition") {
            const inner = statement.namedChildren.find((child) => child.type === "function_definition" || child.type === "class_definition");
            if (inner !== undefined) {
                const name = inner.childForFieldName("name");
                if (name !== null)
                    record(name.text, "definition", null);
            }
        }
        else if (statement.type === "expression_statement") {
            const inner = statement.namedChildren[0];
            if (inner !== undefined && inner.type === "assignment") {
                let assignment = inner;
                const targets = new Set();
                // A chained assignment (a = b = value) binds every target
                // to the final value.
                while (assignment !== null && assignment.type === "assignment") {
                    const left = assignment.childForFieldName("left");
                    if (left !== null)
                        collectTargetNames(left, targets);
                    const right = assignment.childForFieldName("right");
                    assignment = right !== null && right.type === "assignment" ? right : null;
                    if (assignment === null && right !== null) {
                        const { kind, aliasOf } = bindingKindForValue(right);
                        for (const name of targets)
                            record(name, kind, aliasOf);
                    }
                }
            }
        }
    }
    // Resolve name aliases (CACHE = SETTINGS): the alias takes the
    // kind of the binding it points at, following the chain.
    for (const binding of bindings.values()) {
        const seen = new Set([binding.name]);
        let current = binding;
        while (current.aliasOf !== null && !seen.has(current.aliasOf)) {
            seen.add(current.aliasOf);
            const next = bindings.get(current.aliasOf);
            if (next === undefined)
                break;
            current = next;
        }
        if (current !== binding && current.aliasOf === null) {
            binding.kind = current.kind === "definition" || current.kind === "import" ? "immutable" : current.kind;
        }
        binding.aliasOf = null;
    }
    return bindings;
}
// The statement node a candidate is written as, climbing through
// the wrappers that do not change what encloses it: an expression
// statement for a bound lambda's assignment, a decorated
// definition for a decorated class.
function statementNode(node) {
    let current = node;
    while (current.parent !== null &&
        (current.parent.type === "expression_statement" || current.parent.type === "decorated_definition")) {
        current = current.parent;
    }
    return current;
}
function isModuleLevel(node, root) {
    return statementNode(node).parent === root;
}
// The class a def is a method of: the nearest enclosing class
// whose body block holds it, with no other def in between.
function enclosingClass(fn) {
    let current = fn;
    while (current.parent !== null) {
        const parent = current.parent;
        if (parent.type === "class_definition" && current.type === "block")
            return parent;
        if (parent.type === "function_definition")
            return null;
        current = parent;
    }
    return null;
}
function collectCandidates(root) {
    const candidates = [];
    walkPython(root, (node) => {
        if (node.type === "function_definition") {
            const name = node.childForFieldName("name");
            if (name === null)
                return;
            let topNode = node;
            if (node.parent !== null && node.parent.type === "decorated_definition") {
                topNode = node.parent;
            }
            const classNode = enclosingClass(node);
            const params = parameterNames(node.childForFieldName("parameters"));
            candidates.push({
                name: name.text,
                kind: classNode !== null ? "method" : "declaration",
                params,
                receiver: classNode !== null && params.length > 0 ? params[0] : null,
                topNode,
                fnNode: node,
                moduleLevel: isModuleLevel(topNode, root),
                className: classNode !== null ? (classNode.childForFieldName("name")?.text ?? null) : null,
                classModuleLevel: classNode !== null ? isModuleLevel(classNode, root) : false,
            });
        }
        if (node.type === "assignment") {
            const left = node.childForFieldName("left");
            const right = node.childForFieldName("right");
            if (left !== null && right !== null && left.type === "identifier" && right.type === "lambda") {
                candidates.push({
                    name: left.text,
                    kind: "bound",
                    params: parameterNames(right.childForFieldName("parameters")),
                    receiver: null,
                    topNode: node,
                    fnNode: right,
                    moduleLevel: isModuleLevel(node, root),
                    className: null,
                    classModuleLevel: false,
                });
            }
        }
    });
    candidates.sort((a, b) => a.topNode.startIndex - b.topNode.startIndex);
    return candidates;
}
// Lambdas that are not bound to a name are anonymous callbacks:
// reported as a per-file count, exactly as discover.js reports
// them, and never classified. A lambda node counts only when it
// carries its parameters field: the lambda keyword token reports
// the same node type in this grammar version and is not a lambda
// expression.
function countAnonymousLambdas(root, candidates) {
    const bound = new Set(candidates.map((candidate) => candidate.fnNode));
    let count = 0;
    walkPython(root, (node) => {
        if (node.type === "lambda" && node.childForFieldName("parameters") !== null && !bound.has(node)) {
            count += 1;
        }
    });
    return count;
}
// The function's own source: the slice of the file the candidate
// was found in, from its first decorator (or its def line) to the
// end of its body. No rebuilding is needed (see the header).
function extractorSourceFor(source, candidate) {
    return source.slice(candidate.topNode.startIndex, candidate.topNode.endIndex);
}
function isExported(candidate) {
    if (candidate.name.startsWith("_"))
        return false;
    if (candidate.kind === "method") {
        return (candidate.classModuleLevel &&
            candidate.className !== null &&
            !candidate.className.startsWith("_"));
    }
    return candidate.moduleLevel;
}
// ---------------------------------------------------------------------------
// Body analysis: module state, receiver mutation, input mutation
// ---------------------------------------------------------------------------
// List, dict and set methods that change the object they are
// called on in place: the Python counterpart of discover.js's
// MUTATING_METHODS.
const MUTATING_METHODS_PY = new Set([
    "add",
    "append",
    "clear",
    "discard",
    "extend",
    "insert",
    "pop",
    "popitem",
    "remove",
    "reverse",
    "setdefault",
    "sort",
    "update",
]);
const COMPREHENSION_TYPES = new Set([
    "list_comprehension",
    "set_comprehension",
    "dictionary_comprehension",
    "generator_expression",
]);
// Visits the nodes of one scope's own body: blocks, statements and
// comprehensions are walked through, but a nested definition's
// body is a scope of its own and is not entered (the definition
// node itself is visited, so its name can be recorded as a
// binding of this scope).
function walkOwnScope(root, visit) {
    const descend = (node) => {
        visit(node);
        if (node !== root &&
            (node.type === "function_definition" || node.type === "lambda" || node.type === "class_definition")) {
            return;
        }
        for (const child of node.namedChildren)
            descend(child);
    };
    descend(root);
}
// Every name a scope's own body binds: assignment and loop and
// with targets, walrus targets, imports made in the body, and the
// names of nested definitions. Comprehension targets are not
// included: they bind in the comprehension, not in this scope
// (a walrus inside a comprehension does bind here, and is
// included, as Python specifies).
function collectLocalBindings(body) {
    const bound = new Set();
    walkOwnScope(body, (node) => {
        if (node.type === "function_definition" || node.type === "class_definition") {
            if (node !== body) {
                const name = node.childForFieldName("name");
                if (name !== null)
                    bound.add(name.text);
            }
            return;
        }
        if (node.type === "assignment" || node.type === "augmented_assignment" || node.type === "for_statement") {
            const left = node.childForFieldName("left");
            if (left !== null)
                collectTargetNames(left, bound);
        }
        if (node.type === "import_statement" || node.type === "import_from_statement") {
            importedNames(node, bound);
        }
        if (node.type === "named_expression") {
            const name = node.childForFieldName("name");
            if (name !== null)
                bound.add(name.text);
        }
        if (node.type === "as_pattern_target") {
            for (const child of node.namedChildren) {
                if (child.type === "identifier")
                    bound.add(child.text);
            }
        }
    });
    return bound;
}
// The root of a member expression: the plain name an attribute or
// subscript chain is built on, with the index expressions along
// the way collected separately (they are ordinary reads). A chain
// rooted at a call or any other expression has no plain root.
function rootOf(expression) {
    const indexExpressions = [];
    let current = expression;
    for (;;) {
        if (current.type === "attribute") {
            const object = current.childForFieldName("object");
            if (object === null)
                return { root: null, indexExpressions };
            current = object;
        }
        else if (current.type === "subscript") {
            const value = current.childForFieldName("value");
            for (const child of current.namedChildren) {
                if (child !== value)
                    indexExpressions.push(child);
            }
            if (value === null)
                return { root: null, indexExpressions };
            current = value;
        }
        else if (current.type === "parenthesized_expression") {
            const inner = current.namedChildren[0];
            if (inner === undefined)
                return { root: null, indexExpressions };
            current = inner;
        }
        else {
            break;
        }
    }
    return { root: current.type === "identifier" ? current : null, indexExpressions };
}
// One-level aliases in the candidate's own scope (alias = param,
// alias = param.member, alias = a module binding, and chains of
// those), resolved to what the alias ultimately names: a parameter
// or a module binding. Mirrors discover.js's alias fixpoint,
// including its bluntness: statement order is not considered.
function collectAliases(body, params, bindings) {
    const direct = new Map();
    walkOwnScope(body, (node) => {
        if (node.type !== "assignment")
            return;
        const left = node.childForFieldName("left");
        const right = node.childForFieldName("right");
        if (left === null || right === null || left.type !== "identifier")
            return;
        const { root } = rootOf(right);
        if (root !== null)
            direct.set(left.text, root.text);
    });
    const aliases = new Map();
    let changed = true;
    while (changed) {
        changed = false;
        for (const [name, rootName] of direct) {
            if (aliases.has(name))
                continue;
            let resolved = null;
            if (params.has(rootName))
                resolved = { type: "param", name: rootName };
            else if (aliases.has(rootName))
                resolved = aliases.get(rootName);
            else if (bindings.has(rootName)) {
                resolved = { type: "module", name: rootName, kind: bindings.get(rootName).kind };
            }
            if (resolved !== null) {
                aliases.set(name, resolved);
                changed = true;
            }
        }
    }
    return aliases;
}
// Walks a candidate's body with a scope stack, resolving every
// name it meets the way Python would (innermost binding wins;
// class scopes are skipped from inside a method, as Python skips
// them), and records the three kinds of event the classification
// judges: member writes and mutating calls on module bindings and
// on parameters, and plain reads of module bindings whose values
// can change.
class BodyAnalyser {
    candidate;
    bindings;
    params;
    aliases;
    scopes = [];
    events = { moduleWrites: [], moduleReads: [], paramWrites: new Set() };
    constructor(candidate, bindings, params, aliases) {
        this.candidate = candidate;
        this.bindings = bindings;
        this.params = params;
        this.aliases = aliases;
    }
    analyse() {
        const body = this.candidate.fnNode.childForFieldName("body");
        if (body === null)
            return this.events;
        const bound = new Set(this.params);
        for (const name of collectLocalBindings(body))
            bound.add(name);
        this.scopes.push({ kind: "candidate", bound });
        this.visit(body);
        this.scopes.pop();
        return this.events;
    }
    resolve(name) {
        let crossedFunction = false;
        for (let i = this.scopes.length - 1; i >= 0; i -= 1) {
            const scope = this.scopes[i];
            if (scope.kind === "class" && crossedFunction)
                continue;
            if (scope.bound.has(name)) {
                if (scope.kind === "candidate") {
                    const alias = this.aliases.get(name);
                    if (alias !== undefined)
                        return alias;
                    if (this.params.has(name))
                        return { type: "param", name };
                }
                return { type: "local" };
            }
            if (scope.kind === "function" || scope.kind === "candidate")
                crossedFunction = true;
        }
        const binding = this.bindings.get(name);
        if (binding !== undefined)
            return { type: "module", name, kind: binding.kind };
        return { type: "unknown" };
    }
    recordMemberWrite(root) {
        if (root === null)
            return;
        const resolved = this.resolve(root.text);
        if (resolved.type === "param") {
            this.events.paramWrites.add(resolved.name);
        }
        else if (resolved.type === "module" && (resolved.kind === "mutable" || resolved.kind === "other")) {
            if (!this.events.moduleWrites.includes(resolved.name))
                this.events.moduleWrites.push(resolved.name);
        }
    }
    recordRead(node) {
        const resolved = this.resolve(node.text);
        if (resolved.type === "module" && (resolved.kind === "mutable" || resolved.kind === "other")) {
            if (!this.events.moduleReads.includes(resolved.name))
                this.events.moduleReads.push(resolved.name);
        }
    }
    // An assignment target: member targets are writes through the
    // name they are rooted at; plain names and destructuring
    // patterns bind and record nothing.
    visitTarget(node) {
        if (node.type === "attribute" || node.type === "subscript") {
            const { root, indexExpressions } = rootOf(node);
            this.recordMemberWrite(root);
            for (const expression of indexExpressions)
                this.visit(expression);
            return;
        }
        if (node.type === "identifier")
            return;
        for (const child of node.namedChildren)
            this.visitTarget(child);
    }
    visitFunctionBody(fn) {
        const body = fn.childForFieldName("body");
        if (body === null)
            return;
        const bound = new Set(parameterNames(fn.childForFieldName("parameters")));
        for (const name of collectLocalBindings(body))
            bound.add(name);
        this.scopes.push({ kind: "function", bound });
        this.visit(body);
        this.scopes.pop();
    }
    visit(node) {
        switch (node.type) {
            case "function_definition":
                this.visitFunctionBody(node);
                return;
            case "lambda": {
                const body = node.childForFieldName("body");
                if (body === null)
                    return;
                const bound = new Set(parameterNames(node.childForFieldName("parameters")));
                for (const name of collectLocalBindings(body))
                    bound.add(name);
                this.scopes.push({ kind: "function", bound });
                this.visit(body);
                this.scopes.pop();
                return;
            }
            case "decorated_definition":
                for (const child of node.namedChildren)
                    this.visit(child);
                return;
            case "class_definition": {
                const superclasses = node.childForFieldName("superclasses");
                if (superclasses !== null)
                    this.visit(superclasses);
                const body = node.childForFieldName("body");
                if (body === null)
                    return;
                this.scopes.push({ kind: "class", bound: collectLocalBindings(body) });
                this.visit(body);
                this.scopes.pop();
                return;
            }
            case "assignment": {
                const left = node.childForFieldName("left");
                const right = node.childForFieldName("right");
                if (left !== null)
                    this.visitTarget(left);
                if (right !== null)
                    this.visit(right);
                return;
            }
            case "augmented_assignment": {
                const left = node.childForFieldName("left");
                const right = node.childForFieldName("right");
                if (left !== null) {
                    if (left.type === "identifier") {
                        // An augmented assignment rebinds the name, and for a
                        // list or dict argument it also changes the caller's
                        // object in place; the JavaScript screen's blunt
                        // treatment of ++ and -- on an argument is mirrored
                        // here by counting it as a write through the argument.
                        const resolved = this.resolve(left.text);
                        if (resolved.type === "param")
                            this.events.paramWrites.add(resolved.name);
                        else if (resolved.type === "module")
                            this.recordMemberWrite(left);
                    }
                    else {
                        this.visitTarget(left);
                    }
                }
                if (right !== null)
                    this.visit(right);
                return;
            }
            case "delete_statement":
                for (const child of node.namedChildren) {
                    if (child.type === "attribute" || child.type === "subscript")
                        this.visitTarget(child);
                    else if (child.type !== "identifier")
                        this.visit(child);
                }
                return;
            case "call": {
                const callee = node.childForFieldName("function");
                if (callee !== null) {
                    if (callee.type === "attribute") {
                        const method = callee.childForFieldName("attribute");
                        if (method !== null && MUTATING_METHODS_PY.has(method.text)) {
                            const { root, indexExpressions } = rootOf(callee);
                            this.recordMemberWrite(root);
                            for (const expression of indexExpressions)
                                this.visit(expression);
                        }
                        else {
                            this.visit(callee);
                        }
                    }
                    else if (callee.type !== "identifier") {
                        this.visit(callee);
                    }
                }
                const argumentList = node.namedChildren.find((child) => child.type === "argument_list");
                if (argumentList !== undefined) {
                    for (const child of argumentList.namedChildren)
                        this.visit(child);
                }
                return;
            }
            case "attribute": {
                const object = node.childForFieldName("object");
                if (object !== null)
                    this.visit(object);
                return;
            }
            case "identifier":
                this.recordRead(node);
                return;
            case "import_statement":
            case "import_from_statement":
            case "global_statement":
            case "parameters":
            case "lambda_parameters":
                return;
            case "for_statement": {
                const right = node.childForFieldName("right");
                const body = node.childForFieldName("body");
                if (right !== null)
                    this.visit(right);
                if (body !== null)
                    this.visit(body);
                return;
            }
            case "for_in_clause": {
                const right = node.childForFieldName("right");
                if (right !== null)
                    this.visit(right);
                return;
            }
            case "list_comprehension":
            case "set_comprehension":
            case "dictionary_comprehension":
            case "generator_expression": {
                const bound = new Set();
                walkOwnScope(node, (inner) => {
                    if (inner.type === "for_in_clause") {
                        const left = inner.childForFieldName("left");
                        if (left !== null)
                            collectTargetNames(left, bound);
                    }
                });
                this.scopes.push({ kind: "comprehension", bound });
                for (const child of node.namedChildren)
                    this.visit(child);
                this.scopes.pop();
                return;
            }
            case "as_pattern": {
                const value = node.namedChildren[0];
                if (value !== undefined)
                    this.visit(value);
                return;
            }
            case "keyword_argument": {
                const value = node.childForFieldName("value");
                if (value !== null)
                    this.visit(value);
                return;
            }
            case "named_expression": {
                const value = node.childForFieldName("value");
                if (value !== null)
                    this.visit(value);
                return;
            }
            case "except_clause": {
                const children = node.namedChildren;
                const hasAlias = node.children.some((child) => child.type === "as");
                children.forEach((child, index) => {
                    if (hasAlias && index === children.length - 1 && child.type === "identifier")
                        return;
                    this.visit(child);
                });
                return;
            }
            default:
                for (const child of node.namedChildren)
                    this.visit(child);
                return;
        }
    }
}
// The eligibility classification, in discover.js's order: parse
// error, purity screen, module-level state, receiver mutation,
// input mutation. The extractor step that closes the JavaScript
// classification joins when the Python extractor lands (card 174).
function classifyPythonFunction(candidate, extractorSource, bindings) {
    if (functionParseErrorPython(extractorSource) !== null) {
        return { eligible: false, reason: PARSE_ERROR_REASON };
    }
    const screen = checkPythonPurity(extractorSource);
    if (!screen.ok)
        return { eligible: false, reason: screen.reason };
    const body = candidate.fnNode.childForFieldName("body");
    if (body === null)
        return { eligible: true };
    const params = new Set(candidate.params);
    const aliases = collectAliases(body, params, bindings);
    const events = new BodyAnalyser(candidate, bindings, params, aliases).analyse();
    if (events.moduleWrites.length > 0) {
        return { eligible: false, reason: `Mutates module-level state (${events.moduleWrites[0]})` };
    }
    if (events.moduleReads.length > 0) {
        return {
            eligible: false,
            reason: `Reads module-level state (${events.moduleReads[0]}) that can change between calls`,
        };
    }
    if (candidate.kind === "method" &&
        candidate.receiver !== null &&
        events.paramWrites.has(candidate.receiver)) {
        return {
            eligible: false,
            reason: `Mutates the object it is called on (${candidate.receiver}), which is not one of its arguments`,
        };
    }
    for (const param of candidate.params) {
        if (candidate.kind === "method" && param === candidate.receiver)
            continue;
        if (events.paramWrites.has(param)) {
            return { eligible: false, reason: `Mutates its input argument (${param})` };
        }
    }
    return { eligible: true };
}
// Finds and classifies every function candidate in one Python
// source file. A path that classifies out of scope (dependency
// code, a test file, not Python) returns that classification with
// no functions, exactly as discoverInSource does.
export function discoverPythonInSource(path, source, options = {}) {
    const classification = classifyPythonPath(path);
    if (classification !== null) {
        return { path, classification, functions: [], anonymousCallbacks: 0 };
    }
    const tree = parsePython(source);
    const bindings = collectModuleBindings(tree.rootNode);
    const candidates = collectCandidates(tree.rootNode);
    const anonymousCallbacks = countAnonymousLambdas(tree.rootNode, candidates);
    const functions = candidates.map((candidate) => {
        const extractorSource = extractorSourceFor(source, candidate);
        const verdict = classifyPythonFunction(candidate, extractorSource, bindings);
        const record = {
            name: candidate.name,
            file: path,
            line: candidate.topNode.startPosition.row + 1,
            exported: isExported(candidate),
            eligible: verdict.eligible,
            kind: candidate.kind,
        };
        if (!verdict.eligible && verdict.reason !== undefined)
            record.reason = verdict.reason;
        if (options.includeSource)
            record.source = extractorSource;
        return record;
    });
    return { path, functions, anonymousCallbacks };
}
// Walks a whole repository tree of { path, source } files and
// accounts for every file and every function found, with the same
// shape and the same reconciliation identities as discoverInTree.
export function discoverPythonInTree(files, options = {}) {
    const list = Array.isArray(files) ? files : [];
    const capped = list.length > MAX_FILES_WALKED;
    const walked = capped ? list.slice(0, MAX_FILES_WALKED) : list;
    const functions = [];
    const ineligible = [];
    const skippedFiles = [];
    let filesScanned = 0;
    let filesSkipped = 0;
    let dependencyFiles = 0;
    let testFiles = 0;
    let anonymousCallbacks = 0;
    let unsupportedExtensionFiles = 0;
    const unsupportedExtensionSkips = [];
    for (const file of walked) {
        const classification = classifyPythonPath(file?.path);
        if (classification !== null) {
            filesSkipped += 1;
            if (classification === "dependency code")
                dependencyFiles += 1;
            else if (classification === "test file (out of v1 scan scope)")
                testFiles += 1;
            skippedFiles.push({ path: file.path, classification });
            continue;
        }
        const hasPythonExtension = typeof file?.path === "string" &&
            PYTHON_EXTENSIONS.some((extension) => file.path.toLowerCase().endsWith(extension));
        if (!hasPythonExtension) {
            filesSkipped += 1;
            unsupportedExtensionFiles += 1;
            unsupportedExtensionSkips.push({
                path: file.path,
                classification: "not a Python file (unsupported extension)",
            });
            continue;
        }
        filesScanned += 1;
        const found = discoverPythonInSource(file.path, typeof file.source === "string" ? file.source : "", options);
        anonymousCallbacks += found.anonymousCallbacks;
        for (const fn of found.functions) {
            if (fn.eligible)
                functions.push(fn);
            else
                ineligible.push(fn);
        }
    }
    const skippedList = [];
    for (const skip of skippedFiles) {
        if (skip.classification === "not Python") {
            skippedList.push({ path: skip.path, classification: `${skip.path} (not a Python file)` });
        }
        else {
            skippedList.push(skip);
        }
    }
    for (const skip of unsupportedExtensionSkips)
        skippedList.push(skip);
    const summary = {
        filesSeen: list.length,
        filesWalked: walked.length,
        filesCapped: capped,
        filesScanned,
        filesSkipped,
        dependencyFiles,
        testFiles,
        unsupportedExtensionFiles,
        functionsFound: functions.length + ineligible.length,
        eligible: functions.length,
        ineligible: ineligible.length,
        anonymousCallbacks,
    };
    return { functions, ineligible, skippedFiles: skippedList, summary };
}
