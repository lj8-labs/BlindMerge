// Discovery for Java: finds the methods in Java sources and
// decides which ones the rest of the engine can test, mirroring
// src/discovery/python.js stage for stage so a Java repo and a
// Python repo produce the same accounting shape.
//
//   - classifyJavaPath(path) sorts a repo-relative path into the
//     same buckets classifyPath uses (dependency code, test file,
//     and so on) with Java's conventions in place of Python's.
//   - discoverJavaInSource(path, source) finds one file's method
//     candidates on the Java parse tree (src/parser/java.js) and
//     classifies each one: parse error, then the Java purity
//     screen (src/runner/purity-java.js), then the class-state,
//     receiver-mutation and input-mutation analysis below, in
//     the same order discover.js and python.js classify.
//   - discoverJavaInTree(files) walks a whole repo tree with the
//     same full accounting (and the same reconciliation
//     identities) as discoverInTree.
//
// Decisions worth recording, because the Java answers differ from
// the Python ones for language reasons:
//
//   - The candidates are method declarations only. A constructor
//     creates an object rather than computing a value from its
//     arguments, and a lambda is not a candidate in this pack
//     (Python's bound lambdas are candidates because a Python
//     lambda is a function value like any other; a Java lambda's
//     type is a functional interface, and whether the engine can
//     call one is the harness card's question). A lambda that is
//     not bound to a name by a declaration or an assignment is
//     counted as an anonymous callback, as discover.js counts
//     them; a bound lambda is neither a candidate nor counted.
//   - A candidate's own source needs no rebuilding, as in
//     Python: the method declaration's text, sliced from the
//     tree, is the unit the screen reads, parsed inside a
//     synthetic class body because a method has no parse outside
//     one (src/parser/java.js).
//   - "Exported" reads Java's own access rules instead of a name
//     convention: a method is exported when it carries the public
//     modifier and every type enclosing it is public and the
//     outermost of them is a top-level type in the file.
//   - The module-state extension's Java analogue is class-level
//     state: the static fields of the types declared in the file.
//     A static field's value is read from its initialiser the way
//     Python reads a module binding's assignment: a non-final
//     field can be rebound, so it can change; a final field
//     holding a created object, an array creation or an array
//     initialiser holds a value whose contents can change; a
//     final field holding a plain literal cannot change; anything
//     else is treated as able to change, because discovery cannot
//     see what the expression produces. The reasons name it
//     class-level state, where Python's name module-level state:
//     the unit of state in Java is the class.
//   - The receiver of an instance method is `this`, not a named
//     parameter: a write through `this`, or through a bare field
//     name that resolves to an instance field of an enclosing
//     type, is a receiver write. A static method has no receiver.
//   - Java passes arguments by value, so rebinding a parameter's
//     own name inside the method changes nothing the caller can
//     see, and is not input mutation (Python's augmented
//     assignment on a bare name is, because Python's += on a list
//     mutates in place; Java has no in-place rebind). Input
//     mutation in Java is a write through the argument: an array
//     element write, a field write, a mutating method call on it,
//     or a call to a known mutating utility (Arrays.sort,
//     Arrays.fill, and the Collections mutators) with the
//     argument in the mutated position.
//   - The extractor classification that closes the JavaScript
//     classification (discover.js's step 4) joins this one when
//     the Java extractor rule pack lands (card 167); until then
//     the purity screen is the last testability gate, and the
//     header of src/language/java.js records the same.
//
// The analysis is blunt in the same places the Python one is:
// aliases are followed through the whole body without regard to
// statement order, and a mutating call or member write is charged
// to the name it is rooted at as written.
import { parseJava, walkJava, functionParseErrorJava } from "../parser/java.js";
import { PARSE_ERROR_REASON } from "../parser/parse.js";
import { checkJavaPurity, parameterNamesJava, modifierKeywords } from "../runner/purity-java.js";
import { MAX_FILES_WALKED } from "./discover.js";
export const JAVA_EXTENSIONS = [".java"];
// ---------------------------------------------------------------------------
// Path classification
// ---------------------------------------------------------------------------
const DEPENDENCY_SEGMENTS = new Set(["third_party"]);
const NOT_SOURCE_SEGMENTS = new Set([".git", ".hg", ".svn"]);
const GENERATED_SEGMENTS = new Set(["target", "build", "vendor", "generated-sources"]);
const TEST_SEGMENTS = new Set(["test", "tests"]);
// The Java mirror of classifyPath: dependency code first, then
// non-source directories, generated and vendored trees, test
// files (anything under a test directory, or a file named the
// way the Java build tools name tests: Test*.java, *Test.java,
// *Tests.java, *TestCase.java, the Maven Surefire patterns),
// then the extension check. Returns null for an ordinary in-scope
// Java source file.
export function classifyJavaPath(path) {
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
        (basename.endsWith(".java") &&
            ((basename.startsWith("Test") && basename.length > "Test.java".length) ||
                basename.endsWith("Test.java") ||
                basename.endsWith("Tests.java") ||
                basename.endsWith("TestCase.java")))) {
        return "test file (out of v1 scan scope)";
    }
    if (!basename.endsWith(".java"))
        return "not Java";
    return null;
}
const TYPE_DECLARATION_TYPES = new Set([
    "class_declaration",
    "interface_declaration",
    "enum_declaration",
    "record_declaration",
    "annotation_type_declaration",
]);
const LITERAL_TYPES = new Set([
    "decimal_integer_literal",
    "hex_integer_literal",
    "octal_integer_literal",
    "binary_integer_literal",
    "decimal_floating_point_literal",
    "hex_floating_point_literal",
    "character_literal",
    "string_literal",
    "text_block",
    "true",
    "false",
    "null_literal",
]);
const MUTABLE_VALUE_TYPES = new Set([
    "object_creation_expression",
    "array_creation_expression",
    "array_initializer",
]);
// Is this value expression a literal that cannot change between
// calls? Numbers (including negated ones), strings, characters,
// booleans and null.
function isImmutableValue(node) {
    if (LITERAL_TYPES.has(node.type))
        return true;
    if (node.type === "unary_expression") {
        const operand = node.namedChildren[node.namedChildren.length - 1];
        return operand !== undefined && LITERAL_TYPES.has(operand.type);
    }
    return false;
}
// The body node a type declaration's members sit directly under.
function typeBody(node) {
    return node.childForFieldName("body");
}
// Every type declared in the file, as ClassInfo records linked to
// their enclosing types, plus a registry by simple name for
// resolving qualified reaches (Outer.CONSTANT).
function collectClassInfos(root) {
    const byNode = new Map();
    const byName = new Map();
    const typeNodes = [];
    walkJava(root, (node) => {
        if (TYPE_DECLARATION_TYPES.has(node.type))
            typeNodes.push(node);
    });
    // Outermost first, so a nested type's parent record exists by
    // the time the nested type is built.
    typeNodes.sort((a, b) => a.startIndex - b.startIndex || b.endIndex - a.endIndex);
    for (const node of typeNodes) {
        let parent = null;
        let ancestor = node.parent;
        while (ancestor !== null) {
            if (byNode.has(ancestor)) {
                parent = byNode.get(ancestor);
                break;
            }
            ancestor = ancestor.parent;
        }
        const nameNode = node.childForFieldName("name");
        const info = {
            node,
            name: nameNode !== null ? nameNode.text : null,
            isPublic: modifierKeywords(node).has("public"),
            parent,
            staticFields: new Map(),
            instanceFields: new Set(),
        };
        byNode.set(node, info);
        if (info.name !== null)
            byName.set(info.name, info);
        const body = typeBody(node);
        if (body === null)
            continue;
        // First pass: the raw declarators, so a field's kind can be
        // resolved against the class's other fields in the second.
        const raw = [];
        for (const member of body.namedChildren) {
            if (member.type !== "field_declaration")
                continue;
            const keywords = modifierKeywords(member);
            for (const declarator of member.namedChildren) {
                if (declarator.type !== "variable_declarator")
                    continue;
                const name = declarator.childForFieldName("name");
                if (name === null)
                    continue;
                raw.push({
                    name: name.text,
                    isStatic: keywords.has("static"),
                    isFinal: keywords.has("final"),
                    value: declarator.childForFieldName("value"),
                });
            }
        }
        const kinds = new Map();
        const aliasOf = new Map();
        for (const field of raw) {
            if (!field.isStatic) {
                info.instanceFields.add(field.name);
                continue;
            }
            if (!field.isFinal) {
                kinds.set(field.name, "mutable");
            }
            else if (field.value === null) {
                kinds.set(field.name, "other");
            }
            else if (MUTABLE_VALUE_TYPES.has(field.value.type)) {
                kinds.set(field.name, "mutable");
            }
            else if (isImmutableValue(field.value)) {
                kinds.set(field.name, "immutable");
            }
            else if (field.value.type === "identifier") {
                aliasOf.set(field.name, field.value.text);
                kinds.set(field.name, "other");
            }
            else {
                kinds.set(field.name, "other");
            }
        }
        // Resolve name aliases (LIMIT = DEFAULT_LIMIT): the alias
        // takes the kind of the field it points at, following the
        // chain, the way Python's module bindings resolve.
        for (const [name, target] of aliasOf) {
            const seen = new Set([name]);
            let current = target;
            while (aliasOf.has(current) && !seen.has(current)) {
                seen.add(current);
                current = aliasOf.get(current);
            }
            if (!aliasOf.has(current) && kinds.has(current)) {
                kinds.set(name, kinds.get(current));
            }
        }
        info.staticFields = kinds;
    }
    return { byNode, byName };
}
// The chain of ClassInfo records enclosing a node, innermost
// first.
function classChainFor(node, byNode) {
    const chain = [];
    let ancestor = node.parent;
    while (ancestor !== null) {
        const info = byNode.get(ancestor);
        if (info !== undefined)
            chain.push(info);
        ancestor = ancestor.parent;
    }
    return chain;
}
function collectCandidates(root, byNode) {
    const candidates = [];
    walkJava(root, (node) => {
        if (node.type !== "method_declaration")
            return;
        const name = node.childForFieldName("name");
        if (name === null)
            return;
        const isStatic = modifierKeywords(node).has("static");
        candidates.push({
            name: name.text,
            kind: isStatic ? "declaration" : "method",
            params: parameterNamesJava(node.childForFieldName("parameters")),
            receiver: isStatic ? null : "this",
            topNode: node,
            fnNode: node,
            classChain: classChainFor(node, byNode),
        });
    });
    candidates.sort((a, b) => a.topNode.startIndex - b.topNode.startIndex);
    return candidates;
}
// Lambdas that are not bound to a name are anonymous callbacks:
// reported as a per-file count, as discover.js reports them, and
// never classified. A lambda is bound when it is the value of a
// variable declarator or the right side of an assignment.
function countAnonymousLambdas(root) {
    let count = 0;
    walkJava(root, (node) => {
        if (node.type !== "lambda_expression")
            return;
        const parent = node.parent;
        if (parent !== null && parent.type === "variable_declarator")
            return;
        if (parent !== null &&
            parent.type === "assignment_expression" &&
            parent.childForFieldName("right") === node) {
            return;
        }
        count += 1;
    });
    return count;
}
// The method's own source: the slice of the file the candidate
// was found in, from its Javadoc comment (when one stands
// immediately before it) through its modifiers to the end of
// its body. The Javadoc rides along because the extractor's
// contract-driven rules read it, exactly as extractAllJava
// slices (src/extractor/extract-java.js); without it those
// rules can never fire on a discovered function, which is what
// the card 182 gate measured before this fix. Only the Javadoc
// standing immediately before the declaration is included: the
// walk crosses line comments, as the extractor's own doc read
// does (separator lines of // comments can sit between a
// Javadoc and its method), and stops at anything else, so no
// unrelated preceding text is pulled in. No other rebuilding
// is needed (see the header).
function extractorSourceFor(source, candidate) {
    let start = candidate.topNode.startIndex;
    let previous = candidate.topNode.previousNamedSibling;
    while (previous !== null && previous.type === "line_comment") {
        previous = previous.previousNamedSibling;
    }
    if (previous !== null &&
        previous.type === "block_comment" &&
        previous.text.startsWith("/**")) {
        start = previous.startIndex;
    }
    return source.slice(start, candidate.topNode.endIndex);
}
function isExported(candidate) {
    if (candidate.classChain.length === 0)
        return false;
    if (!modifierKeywords(candidate.fnNode).has("public"))
        return false;
    for (const info of candidate.classChain) {
        if (!info.isPublic)
            return false;
    }
    const outermost = candidate.classChain[candidate.classChain.length - 1];
    return outermost.parent === null;
}
// ---------------------------------------------------------------------------
// Body analysis: class state, receiver mutation, input mutation
// ---------------------------------------------------------------------------
// Collection and map methods that change the object they are
// called on in place: the Java counterpart of discover.js's
// MUTATING_METHODS and the Python screen's list.
const MUTATING_METHODS_JAVA = new Set([
    "add",
    "addAll",
    "addFirst",
    "addLast",
    "clear",
    "pop",
    "push",
    "put",
    "putAll",
    "putIfAbsent",
    "remove",
    "removeAll",
    "removeIf",
    "replaceAll",
    "retainAll",
    "set",
    "sort",
]);
// Static utility calls that mutate the argument in the mutated
// position (the first argument, in each of these), where the
// mutation is not a call on the argument itself: Arrays.sort and
// Arrays.fill reach the array, and the Collections mutators reach
// the collection. Keyed by the chain root they are reached
// through, as written.
const MUTATING_UTILITY_CALLS = new Map([
    ["Arrays", new Set(["sort", "fill"])],
    [
        "Collections",
        new Set(["sort", "reverse", "shuffle", "fill", "copy", "rotate", "swap"]),
    ],
]);
const SCOPE_STOP_TYPES = new Set([
    "lambda_expression",
    "method_declaration",
    "constructor_declaration",
    ...TYPE_DECLARATION_TYPES,
]);
// Visits the nodes of one scope's own body: blocks, statements
// and expressions are walked through, but a nested definition's
// body is a scope of its own and is not entered (the definition
// node itself is visited, so its name can be recorded as a
// binding of this scope).
function walkOwnScope(root, visit) {
    const descend = (node) => {
        visit(node);
        if (node !== root && SCOPE_STOP_TYPES.has(node.type))
            return;
        for (const child of node.namedChildren)
            descend(child);
    };
    descend(root);
}
// Every name a scope's own body binds: local variable declarators,
// loop variables, catch parameters, and the names of local type
// declarations.
function collectLocalBindings(body) {
    const bound = new Set();
    walkOwnScope(body, (node) => {
        if (node.type === "local_variable_declaration") {
            for (const declarator of node.namedChildren) {
                if (declarator.type !== "variable_declarator")
                    continue;
                const name = declarator.childForFieldName("name");
                if (name !== null)
                    bound.add(name.text);
            }
        }
        if (node.type === "enhanced_for_statement") {
            const name = node.childForFieldName("name");
            if (name !== null)
                bound.add(name.text);
        }
        if (node.type === "catch_formal_parameter") {
            for (const child of node.namedChildren) {
                if (child.type === "identifier")
                    bound.add(child.text);
            }
        }
        if (TYPE_DECLARATION_TYPES.has(node.type) && node !== body) {
            const name = node.childForFieldName("name");
            if (name !== null)
                bound.add(name.text);
        }
    });
    return bound;
}
// The root of a member expression: the plain name or `this` an
// array access or field access chain is built on, with the field
// names and the index expressions along the way collected
// separately (the indexes are ordinary reads). A chain rooted at
// a call, a creation or any other expression has no plain root.
function rootOf(expression) {
    const segments = [];
    const indexExpressions = [];
    let current = expression;
    for (;;) {
        if (current.type === "field_access") {
            const field = current.childForFieldName("field");
            const object = current.childForFieldName("object");
            if (field === null || object === null)
                return { root: null, segments, indexExpressions };
            segments.unshift(field.text);
            current = object;
        }
        else if (current.type === "array_access") {
            const array = current.childForFieldName("array");
            const index = current.childForFieldName("index");
            if (index !== null)
                indexExpressions.push(index);
            if (array === null)
                return { root: null, segments, indexExpressions };
            current = array;
        }
        else if (current.type === "parenthesized_expression") {
            const inner = current.namedChildren[0];
            if (inner === undefined)
                return { root: null, segments, indexExpressions };
            current = inner;
        }
        else if (current.type === "cast_expression") {
            const value = current.childForFieldName("value");
            if (value === null)
                return { root: null, segments, indexExpressions };
            current = value;
        }
        else {
            break;
        }
    }
    return {
        root: current.type === "identifier" || current.type === "this" ? current : null,
        segments,
        indexExpressions,
    };
}
// What a plain field name resolves to against a class chain: a
// static field (class-level state) or an instance field (the
// receiver). Static wins, as it does in Java's own resolution
// when both could be meant; instance fields resolve only for an
// instance method, since a static method cannot reach one
// unqualified.
function resolveFieldName(name, chain, isInstanceMethod) {
    for (const info of chain) {
        const kind = info.staticFields.get(name);
        if (kind !== undefined)
            return { type: "module", name, kind };
    }
    if (isInstanceMethod) {
        for (const info of chain) {
            if (info.instanceFields.has(name))
                return { type: "receiver" };
        }
    }
    return null;
}
// One-level aliases in the candidate's own scope (alias = param,
// alias = param.member, alias = this or this.field, alias = a
// static field, and chains of those), resolved to what the alias
// ultimately names. Mirrors discover python.js's alias fixpoint,
// including its bluntness: statement order is not considered.
function collectAliases(body, params, candidate) {
    const direct = new Map();
    walkOwnScope(body, (node) => {
        if (node.type === "local_variable_declaration") {
            for (const declarator of node.namedChildren) {
                if (declarator.type !== "variable_declarator")
                    continue;
                const name = declarator.childForFieldName("name");
                const value = declarator.childForFieldName("value");
                if (name === null || value === null)
                    continue;
                const { root } = rootOf(value);
                if (root !== null)
                    direct.set(name.text, root.type === "this" ? "this" : root.text);
            }
        }
        if (node.type === "assignment_expression") {
            const left = node.childForFieldName("left");
            const right = node.childForFieldName("right");
            const operator = node.childForFieldName("operator");
            if (left === null || right === null || left.type !== "identifier")
                return;
            if (operator !== null && operator.type !== "=")
                return;
            const { root } = rootOf(right);
            if (root !== null)
                direct.set(left.text, root.type === "this" ? "this" : root.text);
        }
    });
    const isInstanceMethod = candidate.kind === "method";
    const aliases = new Map();
    let changed = true;
    while (changed) {
        changed = false;
        for (const [name, rootName] of direct) {
            if (aliases.has(name))
                continue;
            let resolved = null;
            if (rootName === "this")
                resolved = { type: "receiver" };
            else if (params.has(rootName))
                resolved = { type: "param", name: rootName };
            else if (aliases.has(rootName))
                resolved = aliases.get(rootName);
            else
                resolved = resolveFieldName(rootName, candidate.classChain, isInstanceMethod);
            if (resolved !== null) {
                aliases.set(name, resolved);
                changed = true;
            }
        }
    }
    return aliases;
}
// Walks a candidate's body with a scope stack, resolving every
// name it meets the way Java would (innermost binding wins; a
// type's own scope is skipped from inside a method of a nested
// type, the way Python skips class scopes, with the candidate's
// own class chain consulted after the scopes), and records the
// three kinds of event the classification judges: member writes
// and mutating calls on class-level state and on parameters,
// plain reads of class-level state whose values can change, and
// writes through the receiver.
class BodyAnalyser {
    candidate;
    byName;
    params;
    aliases;
    scopes = [];
    events = {
        moduleWrites: [],
        moduleReads: [],
        paramWrites: new Set(),
        receiverWrites: false,
    };
    constructor(candidate, byName, params, aliases) {
        this.candidate = candidate;
        this.byName = byName;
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
    resolveName(name) {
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
        const field = resolveFieldName(name, this.candidate.classChain, this.candidate.kind === "method");
        if (field !== null)
            return field;
        return { type: "unknown" };
    }
    // A rooted member access (a name, `this`, and the field names
    // along the chain) resolved to what it ultimately reaches.
    resolveAccess(root, segments) {
        if (root.type === "this") {
            if (segments.length > 0) {
                const kind = this.candidate.classChain
                    .map((info) => info.staticFields.get(segments[0]))
                    .find((found) => found !== undefined);
                if (kind !== undefined)
                    return { type: "module", name: segments[0], kind };
            }
            return { type: "receiver" };
        }
        const resolved = this.resolveName(root.text);
        if (resolved.type !== "unknown")
            return resolved;
        // A chain rooted at a type declared in this file reaches that
        // type's static fields: Outer.CACHE is the CACHE binding.
        if (segments.length > 0) {
            const info = this.byName.get(root.text);
            if (info !== undefined) {
                const kind = info.staticFields.get(segments[0]);
                if (kind !== undefined)
                    return { type: "module", name: segments[0], kind };
            }
        }
        return { type: "unknown" };
    }
    recordWrite(resolved) {
        if (resolved.type === "param") {
            this.events.paramWrites.add(resolved.name);
        }
        else if (resolved.type === "receiver") {
            this.events.receiverWrites = true;
        }
        else if (resolved.type === "module" && resolved.kind !== "immutable") {
            if (!this.events.moduleWrites.includes(resolved.name)) {
                this.events.moduleWrites.push(resolved.name);
            }
        }
    }
    recordRead(resolved) {
        if (resolved.type === "module" && resolved.kind !== "immutable") {
            if (!this.events.moduleReads.includes(resolved.name)) {
                this.events.moduleReads.push(resolved.name);
            }
        }
    }
    // An assignment or update target: member targets are writes
    // through the name they are rooted at; a plain name records a
    // write only when it names a field (a static field is class
    // state, an instance field is the receiver), never when it
    // names a parameter or a local, whose rebinding the caller
    // cannot see.
    visitTarget(node) {
        if (node.type === "field_access" || node.type === "array_access") {
            const { root, segments, indexExpressions } = rootOf(node);
            if (root !== null)
                this.recordWrite(this.resolveAccess(root, segments));
            else
                this.visit(node);
            for (const expression of indexExpressions)
                this.visit(expression);
            return;
        }
        if (node.type === "identifier") {
            const resolved = this.resolveName(node.text);
            if (resolved.type === "module" || resolved.type === "receiver") {
                this.recordWrite(resolved);
            }
            return;
        }
        if (node.type === "parenthesized_expression") {
            const inner = node.namedChildren[0];
            if (inner !== undefined)
                this.visitTarget(inner);
            return;
        }
        for (const child of node.namedChildren)
            this.visit(child);
    }
    visitMethodBody(fn) {
        const body = fn.childForFieldName("body");
        if (body === null)
            return;
        const bound = new Set(parameterNamesJava(fn.childForFieldName("parameters")));
        for (const name of collectLocalBindings(body))
            bound.add(name);
        this.scopes.push({ kind: "function", bound });
        this.visit(body);
        this.scopes.pop();
    }
    visit(node) {
        switch (node.type) {
            case "method_declaration":
                this.visitMethodBody(node);
                return;
            case "lambda_expression": {
                const body = node.childForFieldName("body");
                if (body === null)
                    return;
                const bound = new Set();
                const parameters = node.childForFieldName("parameters");
                if (parameters !== null) {
                    if (parameters.type === "formal_parameters") {
                        for (const name of parameterNamesJava(parameters))
                            bound.add(name);
                    }
                    else {
                        for (const child of parameters.namedChildren) {
                            if (child.type === "identifier")
                                bound.add(child.text);
                        }
                    }
                }
                if (body.type === "block") {
                    for (const name of collectLocalBindings(body))
                        bound.add(name);
                }
                this.scopes.push({ kind: "function", bound });
                this.visit(body);
                this.scopes.pop();
                return;
            }
            case "class_declaration":
            case "interface_declaration":
            case "enum_declaration":
            case "record_declaration":
            case "annotation_type_declaration": {
                const body = typeBody(node);
                if (body === null)
                    return;
                const bound = new Set();
                for (const member of body.namedChildren) {
                    if (member.type === "field_declaration") {
                        for (const declarator of member.namedChildren) {
                            if (declarator.type !== "variable_declarator")
                                continue;
                            const name = declarator.childForFieldName("name");
                            if (name !== null)
                                bound.add(name.text);
                        }
                    }
                    if (TYPE_DECLARATION_TYPES.has(member.type)) {
                        const name = member.childForFieldName("name");
                        if (name !== null)
                            bound.add(name.text);
                    }
                }
                this.scopes.push({ kind: "class", bound });
                for (const member of body.namedChildren)
                    this.visit(member);
                this.scopes.pop();
                return;
            }
            case "field_declaration":
                for (const declarator of node.namedChildren) {
                    if (declarator.type !== "variable_declarator")
                        continue;
                    const value = declarator.childForFieldName("value");
                    if (value !== null)
                        this.visit(value);
                }
                return;
            case "local_variable_declaration":
                for (const declarator of node.namedChildren) {
                    if (declarator.type !== "variable_declarator")
                        continue;
                    const value = declarator.childForFieldName("value");
                    if (value !== null)
                        this.visit(value);
                }
                return;
            case "assignment_expression": {
                const left = node.childForFieldName("left");
                const right = node.childForFieldName("right");
                if (left !== null)
                    this.visitTarget(left);
                if (right !== null)
                    this.visit(right);
                return;
            }
            case "update_expression": {
                const operand = node.namedChildren[0];
                if (operand !== undefined)
                    this.visitTarget(operand);
                return;
            }
            case "method_invocation": {
                const name = node.childForFieldName("name");
                const object = node.childForFieldName("object");
                const argumentList = node.childForFieldName("arguments");
                const args = argumentList !== null ? argumentList.namedChildren : [];
                let handledObject = false;
                if (object !== null && name !== null) {
                    const chain = object.type === "field_access"
                        ? fieldChainOf(object)
                        : object.type === "identifier"
                            ? [object.text]
                            : null;
                    // The utility is named by the chain's last segment, so
                    // a fully qualified reach (java.util.Arrays.sort) is
                    // judged the same as the imported spelling.
                    const utility = chain !== null
                        ? MUTATING_UTILITY_CALLS.get(chain[chain.length - 1])
                        : undefined;
                    if (utility !== undefined && utility.has(name.text) && args.length > 0) {
                        // A mutating utility call: the write lands on the
                        // argument in the mutated position (the first).
                        const target = args[0];
                        const { root, segments, indexExpressions } = rootOf(target);
                        if (root !== null)
                            this.recordWrite(this.resolveAccess(root, segments));
                        else
                            this.visit(target);
                        for (const expression of indexExpressions)
                            this.visit(expression);
                        handledObject = true;
                    }
                    else if (MUTATING_METHODS_JAVA.has(name.text)) {
                        const { root, segments, indexExpressions } = rootOf(object);
                        if (root !== null) {
                            this.recordWrite(this.resolveAccess(root, segments));
                            for (const expression of indexExpressions)
                                this.visit(expression);
                        }
                        else {
                            this.visit(object);
                        }
                        handledObject = true;
                    }
                }
                if (!handledObject && object !== null)
                    this.visit(object);
                for (const arg of args)
                    this.visit(arg);
                return;
            }
            case "field_access":
            case "array_access": {
                const { root, segments, indexExpressions } = rootOf(node);
                if (root !== null) {
                    this.recordRead(this.resolveAccess(root, segments));
                }
                else {
                    const object = node.type === "field_access"
                        ? node.childForFieldName("object")
                        : node.childForFieldName("array");
                    if (object !== null)
                        this.visit(object);
                }
                for (const expression of indexExpressions)
                    this.visit(expression);
                return;
            }
            case "object_creation_expression": {
                const argumentList = node.childForFieldName("arguments");
                if (argumentList !== null) {
                    for (const arg of argumentList.namedChildren)
                        this.visit(arg);
                }
                // An anonymous class body is a type scope of its own; its
                // methods are visited under it by the type case above if
                // the body is visited as a class body node, so visit its
                // members directly under a class scope here.
                for (const child of node.namedChildren) {
                    if (child.type === "class_body") {
                        const bound = new Set();
                        for (const member of child.namedChildren) {
                            if (member.type === "field_declaration") {
                                for (const declarator of member.namedChildren) {
                                    if (declarator.type !== "variable_declarator")
                                        continue;
                                    const name = declarator.childForFieldName("name");
                                    if (name !== null)
                                        bound.add(name.text);
                                }
                            }
                        }
                        this.scopes.push({ kind: "class", bound });
                        for (const member of child.namedChildren)
                            this.visit(member);
                        this.scopes.pop();
                    }
                }
                return;
            }
            case "identifier":
                this.recordRead(this.resolveName(node.text));
                return;
            case "formal_parameters":
            case "type_arguments":
                return;
            default:
                for (const child of node.namedChildren)
                    this.visit(child);
                return;
        }
    }
}
// The member chain of a field access rooted at a plain name, or
// null when the reach is rooted at anything else.
function fieldChainOf(node) {
    const parts = [];
    let current = node;
    while (current.type === "field_access") {
        const field = current.childForFieldName("field");
        const object = current.childForFieldName("object");
        if (field === null || object === null)
            return null;
        parts.unshift(field.text);
        current = object;
    }
    if (current.type !== "identifier")
        return null;
    return [current.text, ...parts];
}
// The eligibility classification, in discover.js's order: parse
// error, purity screen, class-level state, receiver mutation,
// input mutation. The extractor step that closes the JavaScript
// classification joins when the Java extractor lands (card 167).
function classifyJavaFunction(candidate, extractorSource, byName) {
    if (functionParseErrorJava(extractorSource) !== null) {
        return { eligible: false, reason: PARSE_ERROR_REASON };
    }
    const screen = checkJavaPurity(extractorSource);
    if (!screen.ok)
        return { eligible: false, reason: screen.reason };
    const body = candidate.fnNode.childForFieldName("body");
    if (body === null)
        return { eligible: true };
    const params = new Set(candidate.params);
    const aliases = collectAliases(body, params, candidate);
    const events = new BodyAnalyser(candidate, byName, params, aliases).analyse();
    if (events.moduleWrites.length > 0) {
        return { eligible: false, reason: `Mutates class-level state (${events.moduleWrites[0]})` };
    }
    if (events.moduleReads.length > 0) {
        return {
            eligible: false,
            reason: `Reads class-level state (${events.moduleReads[0]}) that can change between calls`,
        };
    }
    if (candidate.kind === "method" && events.receiverWrites) {
        return {
            eligible: false,
            reason: "Mutates the object it is called on (this), which is not one of its arguments",
        };
    }
    for (const param of candidate.params) {
        if (events.paramWrites.has(param)) {
            return { eligible: false, reason: `Mutates its input argument (${param})` };
        }
    }
    return { eligible: true };
}
// Finds and classifies every method candidate in one Java source
// file. A path that classifies out of scope (dependency code, a
// test file, not Java) returns that classification with no
// functions, exactly as discoverInSource does.
export function discoverJavaInSource(path, source, options = {}) {
    const classification = classifyJavaPath(path);
    if (classification !== null) {
        return { path, classification, functions: [], anonymousCallbacks: 0 };
    }
    const tree = parseJava(source);
    const { byNode, byName } = collectClassInfos(tree.rootNode);
    const candidates = collectCandidates(tree.rootNode, byNode);
    const anonymousCallbacks = countAnonymousLambdas(tree.rootNode);
    const functions = candidates.map((candidate) => {
        const extractorSource = extractorSourceFor(source, candidate);
        const verdict = classifyJavaFunction(candidate, extractorSource, byName);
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
export function discoverJavaInTree(files, options = {}) {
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
        const classification = classifyJavaPath(file?.path);
        if (classification !== null) {
            filesSkipped += 1;
            if (classification === "dependency code")
                dependencyFiles += 1;
            else if (classification === "test file (out of v1 scan scope)")
                testFiles += 1;
            skippedFiles.push({ path: file.path, classification });
            continue;
        }
        const hasJavaExtension = typeof file?.path === "string" &&
            JAVA_EXTENSIONS.some((extension) => file.path.toLowerCase().endsWith(extension));
        if (!hasJavaExtension) {
            filesSkipped += 1;
            unsupportedExtensionFiles += 1;
            unsupportedExtensionSkips.push({
                path: file.path,
                classification: "not a Java file (unsupported extension)",
            });
            continue;
        }
        filesScanned += 1;
        const found = discoverJavaInSource(file.path, typeof file.source === "string" ? file.source : "", options);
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
        if (skip.classification === "not Java") {
            skippedList.push({ path: skip.path, classification: `${skip.path} (not a Java file)` });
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
