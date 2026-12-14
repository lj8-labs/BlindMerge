// Discovery for C#: finds the methods in C# sources and
// decides which ones the rest of the engine can test, mirroring
// src/discovery/java.js stage for stage so a C# repo and a Java
// repo produce the same accounting shape.
//
//   - classifyCSharpPath(path) sorts a repo-relative path into
//     the same buckets classifyPath uses (dependency code, test
//     file, and so on) with C#'s conventions in place of Java's.
//   - discoverCSharpInSource(path, source) finds one file's
//     method candidates on the C# parse tree
//     (src/parser/csharp.js) and classifies each one: parse
//     error, then the C# purity screen
//     (src/runner/purity-csharp.js), then the class-state,
//     receiver-mutation and input-mutation analysis below, in
//     the same order discover.js, python.js and java.js classify.
//   - discoverCSharpInTree(files) walks a whole repo tree with
//     the same full accounting (and the same reconciliation
//     identities) as discoverInTree.
//
// Decisions worth recording, because the C# answers differ from
// the Java ones for language reasons:
//
//   - The candidates are method declarations only. A constructor
//     creates an object rather than computing a value from its
//     arguments, a property is a value rather than a callable,
//     and a local function is a definition inside a method body,
//     callable only from that body: none of them is a candidate
//     in this pack, and whether the engine can call a local
//     function is the harness card's question. A lambda that is
//     not bound to a name by a declaration or an assignment is
//     counted as an anonymous callback, as discover.js counts
//     them; a bound lambda is neither a candidate nor counted.
//   - A candidate's own source needs no rebuilding, as in Java:
//     the method declaration's text, sliced from the tree with
//     the XML doc comment standing immediately before it, is
//     the unit the screen reads, parsed inside a synthetic class
//     body because a method has no parse outside one
//     (src/parser/csharp.js).
//   - "Exported" reads C#'s own access rules instead of a name
//     convention: a method is exported when it carries the public
//     modifier and every type enclosing it is public and the
//     outermost of them is a top-level type in the file. A
//     namespace around the outermost type does not gate this:
//     namespaces are not types.
//   - The module-state extension's C# analogue is class-level
//     state: the static fields of the types declared in the file.
//     A static field's value is read from its initialiser the way
//     Java reads a field's: a non-readonly field can be rebound,
//     so it can change; a readonly field holding a created
//     object, an array creation or an array initialiser holds a
//     value whose contents can change; a readonly field holding
//     a plain literal cannot change; a const field is immutable
//     by the language's own rule (its value is fixed at compile
//     time); anything else is treated as able to change, because
//     discovery cannot see what the expression produces. The
//     reasons name it class-level state, as Java's do: the unit
//     of state in C# is the class.
//   - The receiver of an instance method is `this`, not a named
//     parameter: a write through `this`, through `base`, or
//     through a bare field or property name that resolves to an
//     instance member of an enclosing type, is a receiver write.
//     A static method has no receiver. Property names are
//     collected with the instance fields because a bare property
//     name inside its own class names the same receiver state.
//   - C# passes arguments by value of the reference, as Java
//     does, so rebinding a plain parameter's own name changes
//     nothing the caller can see and is not input mutation. The
//     deliberate difference: a ref or out parameter IS the
//     caller's variable, so rebinding its name is input
//     mutation, and the classification records it as such.
//     Input mutation otherwise is a write through the argument:
//     an element write, a member write, a mutating method call
//     on it, or a call to a known mutating utility (the Array
//     statics) with the argument in the mutated position, which
//     for Array.Copy is the destination, the second argument.
//   - The extractor classification that closes the JavaScript
//     classification (discover.js's step 4) joins this one when
//     the C# extractor rule pack lands; until then the purity
//     screen is the last testability gate, and the header of
//     src/language/csharp.js records the same.
//
// The analysis is blunt in the same places the Java one is:
// aliases are followed through the whole body without regard to
// statement order, and a mutating call or member write is charged
// to the name it is rooted at as written.
import { parseCSharp, walkCSharp, functionParseErrorCSharp } from "../parser/csharp.js";
import { PARSE_ERROR_REASON } from "../parser/parse.js";
import { checkCSharpPurity, parametersCSharp, parameterNamesCSharp, modifierKeywordsCSharp, } from "../runner/purity-csharp.js";
import { MAX_FILES_WALKED } from "./discover.js";
export const CSHARP_EXTENSIONS = [".cs"];
// ---------------------------------------------------------------------------
// Path classification
// ---------------------------------------------------------------------------
const DEPENDENCY_SEGMENTS = new Set(["third_party", "packages"]);
const NOT_SOURCE_SEGMENTS = new Set([".git", ".hg", ".svn"]);
const GENERATED_SEGMENTS = new Set(["bin", "obj", "vendor"]);
const TEST_SEGMENTS = new Set(["test", "tests"]);
// The C# mirror of classifyPath: dependency code first, then
// non-source directories, generated and vendored trees (the bin
// and obj build output directories, and files the tooling marks
// as generated in their names: .g.cs and .designer.cs), test
// files (anything under a test directory or a *.Tests project
// folder, or a file named the way C# test projects name tests:
// Test*.cs, *Test.cs, *Tests.cs, *TestCase.cs), then the
// extension check. C#'s test frameworks mark tests with
// attributes rather than names, so the name patterns are the
// blunt mirror of the Java ones, recorded here rather than
// presented as complete. Returns null for an ordinary in-scope
// C# source file.
export function classifyCSharpPath(path) {
    if (typeof path !== "string" || path === "")
        return "not source";
    const normalised = path.replace(/\\/g, "/");
    const segments = normalised.split("/").filter((segment) => segment !== "" && segment !== ".");
    const basename = segments.length > 0 ? segments[segments.length - 1] : normalised;
    if (segments.some((segment) => DEPENDENCY_SEGMENTS.has(segment)))
        return "dependency code";
    if (segments.some((segment) => NOT_SOURCE_SEGMENTS.has(segment)))
        return "not source";
    if (segments.some((segment) => GENERATED_SEGMENTS.has(segment)) ||
        basename.endsWith(".g.cs") ||
        basename.endsWith(".designer.cs")) {
        return "generated/vendored";
    }
    if (segments.some((segment) => TEST_SEGMENTS.has(segment) || segment.endsWith(".Tests")) ||
        (basename.endsWith(".cs") &&
            ((basename.startsWith("Test") && basename.length > "Test.cs".length) ||
                basename.endsWith("Test.cs") ||
                basename.endsWith("Tests.cs") ||
                basename.endsWith("TestCase.cs")))) {
        return "test file (out of v1 scan scope)";
    }
    if (!basename.endsWith(".cs"))
        return "not C#";
    return null;
}
const TYPE_DECLARATION_TYPES = new Set([
    "class_declaration",
    "struct_declaration",
    "interface_declaration",
    "record_declaration",
    "enum_declaration",
]);
const LITERAL_TYPES = new Set([
    "integer_literal",
    "real_literal",
    "string_literal",
    "verbatim_string_literal",
    "character_literal",
    "boolean_literal",
    "null_literal",
]);
const MUTABLE_VALUE_TYPES = new Set([
    "object_creation_expression",
    "array_creation_expression",
    "implicit_object_creation_expression",
    "array_initializer",
]);
// Is this value expression a literal that cannot change between
// calls? Numbers (including negated ones), strings, characters,
// booleans and null.
function isImmutableValue(node) {
    if (LITERAL_TYPES.has(node.type))
        return true;
    if (node.type === "prefix_unary_expression") {
        const operand = node.namedChildren[node.namedChildren.length - 1];
        return operand !== undefined && LITERAL_TYPES.has(operand.type);
    }
    return false;
}
// The body node a type declaration's members sit directly under.
function typeBody(node) {
    return node.childForFieldName("body");
}
// The value a variable declarator is initialised with: the named
// child that is not its name (an array declarator's bracket list
// rides on the type or the name in this grammar, never in that
// position as a value).
function declaratorValue(declarator) {
    const name = declarator.childForFieldName("name");
    for (const child of declarator.namedChildren) {
        if (child !== name)
            return child;
    }
    return null;
}
// Every type declared in the file, as ClassInfo records linked
// to their enclosing types, plus a registry by simple name for
// resolving qualified reaches (Outer.CACHE).
function collectClassInfos(root) {
    const byNode = new Map();
    const byName = new Map();
    const typeNodes = [];
    walkCSharp(root, (node) => {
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
            isPublic: modifierKeywordsCSharp(node).has("public"),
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
            if (member.type === "property_declaration") {
                const name = member.childForFieldName("name");
                if (name !== null)
                    info.instanceFields.add(name.text);
                continue;
            }
            if (member.type !== "field_declaration")
                continue;
            const keywords = modifierKeywordsCSharp(member);
            for (const declaration of member.namedChildren) {
                if (declaration.type !== "variable_declaration")
                    continue;
                for (const declarator of declaration.namedChildren) {
                    if (declarator.type !== "variable_declarator")
                        continue;
                    const name = declarator.childForFieldName("name");
                    if (name === null)
                        continue;
                    raw.push({
                        name: name.text,
                        isStatic: keywords.has("static"),
                        isReadonly: keywords.has("readonly"),
                        isConst: keywords.has("const"),
                        value: declaratorValue(declarator),
                    });
                }
            }
        }
        const kinds = new Map();
        const aliasOf = new Map();
        for (const field of raw) {
            if (field.isConst) {
                kinds.set(field.name, "immutable");
                continue;
            }
            if (!field.isStatic) {
                info.instanceFields.add(field.name);
                continue;
            }
            if (!field.isReadonly) {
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
        // chain, the way Java's module bindings resolve.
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
    walkCSharp(root, (node) => {
        if (node.type !== "method_declaration")
            return;
        const name = node.childForFieldName("name");
        if (name === null)
            return;
        const isStatic = modifierKeywordsCSharp(node).has("static");
        const parameters = parametersCSharp(node.childForFieldName("parameters"));
        candidates.push({
            name: name.text,
            kind: isStatic ? "declaration" : "method",
            params: parameters.map((parameter) => parameter.name),
            byRefParams: new Set(parameters.filter((parameter) => parameter.byRef).map((parameter) => parameter.name)),
            receiver: isStatic ? null : "this",
            topNode: node,
            fnNode: node,
            classChain: classChainFor(node, byNode),
        });
    });
    candidates.sort((a, b) => a.topNode.startIndex - b.topNode.startIndex);
    return candidates;
}
// Lambdas and anonymous methods that are not bound to a name are
// anonymous callbacks: reported as a per-file count, as
// discover.js reports them, and never classified. One is bound
// when it is the value of a variable declarator or the right
// side of an assignment.
function countAnonymousCallbacks(root) {
    let count = 0;
    walkCSharp(root, (node) => {
        if (node.type !== "lambda_expression" && node.type !== "anonymous_method_expression")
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
// was found in, from its XML doc comment (when one stands
// immediately before it) through its modifiers to the end of
// its body. The doc comment rides along because the extractor's
// contract-driven rules read it, exactly as extractAllCSharp
// slices (src/extractor/extract-csharp.js); without it those
// rules can never fire on a discovered function, which is what
// the card 183 gate measured before this fix. Only the run of
// /// comment lines immediately preceding the declaration is
// included: any other comment, and any code, stops the walk, so
// no unrelated preceding text is pulled in. No other rebuilding
// is needed (see the header).
function extractorSourceFor(source, candidate) {
    let start = candidate.topNode.startIndex;
    let previous = candidate.topNode.previousNamedSibling;
    while (previous !== null &&
        previous.type === "comment" &&
        previous.text.startsWith("///")) {
        start = previous.startIndex;
        previous = previous.previousNamedSibling;
    }
    return source.slice(start, candidate.topNode.endIndex);
}
function isExported(candidate) {
    if (candidate.classChain.length === 0)
        return false;
    if (!modifierKeywordsCSharp(candidate.fnNode).has("public"))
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
// Collection methods that change the object they are called on
// in place: the C# counterpart of discover.js's MUTATING_METHODS
// and the Java screen's list.
const MUTATING_METHODS_CSHARP = new Set([
    "Add",
    "AddRange",
    "Clear",
    "Dequeue",
    "Enqueue",
    "Insert",
    "InsertRange",
    "Pop",
    "Push",
    "Remove",
    "RemoveAll",
    "RemoveAt",
    "RemoveRange",
    "Reverse",
    "Sort",
]);
// Static utility calls that mutate an argument where the
// mutation is not a call on the argument itself: the Array
// statics reach the array they are handed. Keyed by the chain
// root they are reached through, as written, then by method
// name to the index of the argument in the mutated position:
// the array itself for Sort, Reverse, Fill and Clear, and the
// destination (the second argument) for Copy.
const MUTATING_UTILITY_CALLS = new Map([
    ["Array", new Map([["Sort", 0], ["Reverse", 0], ["Fill", 0], ["Clear", 0], ["Copy", 1]])],
]);
const SCOPE_STOP_TYPES = new Set([
    "lambda_expression",
    "anonymous_method_expression",
    "local_function_statement",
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
// Every name a scope's own body binds: local variable
// declarators (wherever a variable declaration sits in a method
// body it is a local, never a field), foreach variables, catch
// variables, and the names of local functions and local types.
function collectLocalBindings(body) {
    const bound = new Set();
    walkOwnScope(body, (node) => {
        if (node.type === "variable_declaration") {
            for (const declarator of node.namedChildren) {
                if (declarator.type !== "variable_declarator")
                    continue;
                const name = declarator.childForFieldName("name");
                if (name !== null)
                    bound.add(name.text);
            }
        }
        if (node.type === "foreach_statement") {
            // The loop variable is the identifier child that is not
            // the collection expression: it sits before the collection,
            // so it is never the last named child.
            const named = node.namedChildren;
            for (let i = 0; i < named.length - 1; i += 1) {
                if (named[i].type === "identifier")
                    bound.add(named[i].text);
            }
        }
        if (node.type === "catch_declaration") {
            for (const child of node.namedChildren) {
                if (child.type === "identifier")
                    bound.add(child.text);
            }
        }
        if (node.type === "local_function_statement" || TYPE_DECLARATION_TYPES.has(node.type)) {
            if (node !== body) {
                const name = node.childForFieldName("name");
                if (name !== null)
                    bound.add(name.text);
            }
        }
    });
    return bound;
}
// The root of a member expression: the plain name, `this` or
// `base` an element access or member access chain is built on,
// with the member names and the index expressions along the way
// collected separately (the indexes are ordinary reads). A chain
// rooted at a call, a creation or any other expression has no
// plain root.
function rootOf(expression) {
    const segments = [];
    const indexExpressions = [];
    let current = expression;
    for (;;) {
        if (current.type === "member_access_expression") {
            const name = current.childForFieldName("name");
            const object = current.childForFieldName("expression");
            if (name === null || object === null)
                return { root: null, segments, indexExpressions };
            segments.unshift(name.text);
            current = object;
        }
        else if (current.type === "element_access_expression") {
            const object = current.childForFieldName("expression");
            for (const child of current.namedChildren) {
                if (child.type === "bracketed_argument_list") {
                    for (const argument of child.namedChildren) {
                        const inner = argument.namedChildren[argument.namedChildren.length - 1];
                        if (inner !== undefined)
                            indexExpressions.push(inner);
                    }
                }
            }
            if (object === null)
                return { root: null, segments, indexExpressions };
            current = object;
        }
        else if (current.type === "parenthesized_expression") {
            const inner = current.namedChildren[0];
            if (inner === undefined)
                return { root: null, segments, indexExpressions };
            current = inner;
        }
        else if (current.type === "cast_expression") {
            const value = current.namedChildren[current.namedChildren.length - 1];
            if (value === undefined)
                return { root: null, segments, indexExpressions };
            current = value;
        }
        else {
            break;
        }
    }
    return {
        root: current.type === "identifier" || current.type === "this" || current.type === "base"
            ? current
            : null,
        segments,
        indexExpressions,
    };
}
// What a plain field name resolves to against a class chain: a
// static field (class-level state) or an instance member (the
// receiver). Static wins, as it does in C#'s own resolution when
// both could be meant; instance members resolve only for an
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
// The expression an argument node carries: its last named child
// (a name colon or a ref/out modifier rides before it).
function argumentExpression(argument) {
    if (argument.type !== "argument")
        return argument;
    const inner = argument.namedChildren[argument.namedChildren.length - 1];
    return inner === undefined ? null : inner;
}
// One-level aliases in the candidate's own scope (alias = param,
// alias = param.member, alias = this or this.field, alias = a
// static field, and chains of those), resolved to what the alias
// ultimately names. Mirrors discover java.js's alias fixpoint,
// including its bluntness: statement order is not considered.
function collectAliases(body, params, candidate) {
    const direct = new Map();
    const noteValue = (name, value) => {
        const { root } = rootOf(value);
        if (root !== null)
            direct.set(name, root.type === "identifier" ? root.text : root.type);
    };
    walkOwnScope(body, (node) => {
        if (node.type === "variable_declaration") {
            for (const declarator of node.namedChildren) {
                if (declarator.type !== "variable_declarator")
                    continue;
                const name = declarator.childForFieldName("name");
                const value = declaratorValue(declarator);
                if (name === null || value === null)
                    continue;
                noteValue(name.text, value);
            }
        }
        if (node.type === "assignment_expression") {
            const left = node.childForFieldName("left");
            const right = node.childForFieldName("right");
            if (left === null || right === null || left.type !== "identifier")
                return;
            const operator = node.children.find((child) => !child.isNamed);
            if (operator !== undefined && operator.type !== "=")
                return;
            noteValue(left.text, right);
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
            if (rootName === "this" || rootName === "base")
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
// name it meets the way C# would (innermost binding wins; a
// type's own scope is skipped from inside a method of a nested
// type, the way Java skips class scopes, with the candidate's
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
    // A rooted member access (a name, `this` or `base`, and the
    // member names along the chain) resolved to what it ultimately
    // reaches.
    resolveAccess(root, segments) {
        if (root.type === "this" || root.type === "base") {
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
    // Is this name the candidate's own parameter, resolved in the
    // candidate's own scope (the innermost binding wins, so a
    // nested scope's parameter or local of the same name is not)?
    isCandidateParameter(name) {
        for (let i = this.scopes.length - 1; i >= 0; i -= 1) {
            const scope = this.scopes[i];
            if (scope.bound.has(name)) {
                return scope.kind === "candidate" && this.params.has(name);
            }
        }
        return false;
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
    // state, an instance field is the receiver) or a ref/out
    // parameter, whose rebinding the caller sees. Rebinding a
    // plain parameter or a local is not visible to the caller.
    visitTarget(node) {
        if (node.type === "member_access_expression" || node.type === "element_access_expression") {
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
            // A ref or out parameter's own name, bound in the
            // candidate's own scope, is the caller's variable:
            // rebinding it is a write the caller sees. This is checked
            // before alias resolution, because the assignment that
            // rebinds the parameter is itself the event, and the alias
            // fixpoint would otherwise charge the name it was rebound
            // from instead.
            if (this.isCandidateParameter(node.text) && this.candidate.byRefParams.has(node.text)) {
                this.events.paramWrites.add(node.text);
                return;
            }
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
    visitFunctionBody(fn) {
        const body = fn.childForFieldName("body");
        if (body === null)
            return;
        const bound = new Set(parameterNamesCSharp(fn.childForFieldName("parameters")));
        for (const name of collectLocalBindings(body))
            bound.add(name);
        this.scopes.push({ kind: "function", bound });
        this.visit(body);
        this.scopes.pop();
    }
    visit(node) {
        switch (node.type) {
            case "method_declaration":
            case "local_function_statement":
                this.visitFunctionBody(node);
                return;
            case "lambda_expression": {
                const body = node.childForFieldName("body");
                if (body === null)
                    return;
                const bound = new Set();
                const parameters = node.childForFieldName("parameters");
                if (parameters !== null) {
                    if (parameters.type === "parameter_list") {
                        for (const name of parameterNamesCSharp(parameters))
                            bound.add(name);
                    }
                    else if (parameters.type === "parameter") {
                        const name = parameters.childForFieldName("name");
                        if (name !== null)
                            bound.add(name.text);
                    }
                    else if (parameters.type === "identifier") {
                        bound.add(parameters.text);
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
            case "anonymous_method_expression": {
                const bound = new Set();
                let body = null;
                for (const child of node.namedChildren) {
                    if (child.type === "parameter") {
                        const name = child.childForFieldName("name");
                        if (name !== null)
                            bound.add(name.text);
                    }
                    if (child.type === "block")
                        body = child;
                }
                if (body === null)
                    return;
                for (const name of collectLocalBindings(body))
                    bound.add(name);
                this.scopes.push({ kind: "function", bound });
                this.visit(body);
                this.scopes.pop();
                return;
            }
            case "class_declaration":
            case "struct_declaration":
            case "interface_declaration":
            case "record_declaration":
            case "enum_declaration": {
                const body = typeBody(node);
                if (body === null)
                    return;
                const bound = new Set();
                for (const member of body.namedChildren) {
                    if (member.type === "field_declaration") {
                        for (const declaration of member.namedChildren) {
                            if (declaration.type !== "variable_declaration")
                                continue;
                            for (const declarator of declaration.namedChildren) {
                                if (declarator.type !== "variable_declarator")
                                    continue;
                                const name = declarator.childForFieldName("name");
                                if (name !== null)
                                    bound.add(name.text);
                            }
                        }
                    }
                    if (member.type === "property_declaration") {
                        const name = member.childForFieldName("name");
                        if (name !== null)
                            bound.add(name.text);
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
                for (const declaration of node.namedChildren) {
                    if (declaration.type !== "variable_declaration")
                        continue;
                    for (const declarator of declaration.namedChildren) {
                        if (declarator.type !== "variable_declarator")
                            continue;
                        const value = declaratorValue(declarator);
                        if (value !== null)
                            this.visit(value);
                    }
                }
                return;
            case "variable_declaration":
                for (const declarator of node.namedChildren) {
                    if (declarator.type !== "variable_declarator")
                        continue;
                    const value = declaratorValue(declarator);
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
            case "postfix_unary_expression":
            case "prefix_unary_expression": {
                const operand = node.namedChildren[node.namedChildren.length - 1];
                if (operand !== undefined)
                    this.visitTarget(operand);
                return;
            }
            case "invocation_expression": {
                const fn = node.childForFieldName("function");
                const argumentList = node.childForFieldName("arguments");
                const args = argumentList !== null ? argumentList.namedChildren : [];
                let handledObject = false;
                if (fn !== null && fn.type === "member_access_expression") {
                    const name = fn.childForFieldName("name");
                    const object = fn.childForFieldName("expression");
                    if (name !== null && object !== null) {
                        const chain = memberChainOf(object);
                        // The utility is named by the chain's last segment,
                        // so a fully qualified reach (System.Array.Sort) is
                        // judged the same as the imported spelling.
                        const utility = chain !== null ? MUTATING_UTILITY_CALLS.get(chain[chain.length - 1]) : undefined;
                        const position = utility !== undefined ? utility.get(name.text) : undefined;
                        if (position !== undefined && args.length > position) {
                            // A mutating utility call: the write lands on the
                            // argument in the mutated position.
                            const target = argumentExpression(args[position]);
                            if (target !== null) {
                                const { root, segments, indexExpressions } = rootOf(target);
                                if (root !== null)
                                    this.recordWrite(this.resolveAccess(root, segments));
                                else
                                    this.visit(target);
                                for (const expression of indexExpressions)
                                    this.visit(expression);
                            }
                            handledObject = true;
                        }
                        else if (MUTATING_METHODS_CSHARP.has(name.text)) {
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
                }
                if (!handledObject && fn !== null && fn.type === "member_access_expression") {
                    const object = fn.childForFieldName("expression");
                    if (object !== null)
                        this.visit(object);
                }
                for (const arg of args) {
                    const expression = argumentExpression(arg);
                    if (expression !== null)
                        this.visit(expression);
                }
                return;
            }
            case "member_access_expression":
            case "element_access_expression": {
                const { root, segments, indexExpressions } = rootOf(node);
                if (root !== null) {
                    this.recordRead(this.resolveAccess(root, segments));
                }
                else {
                    const object = node.childForFieldName("expression");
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
                    for (const arg of argumentList.namedChildren) {
                        const expression = argumentExpression(arg);
                        if (expression !== null)
                            this.visit(expression);
                    }
                }
                return;
            }
            case "identifier":
                this.recordRead(this.resolveName(node.text));
                return;
            case "parameter_list":
            case "parameter":
                return;
            default:
                for (const child of node.namedChildren)
                    this.visit(child);
                return;
        }
    }
}
// The member chain of a member access rooted at a plain name,
// `this` or `base`, or null when the reach is rooted at anything
// else.
function memberChainOf(node) {
    const parts = [];
    let current = node;
    while (current.type === "member_access_expression") {
        const name = current.childForFieldName("name");
        const object = current.childForFieldName("expression");
        if (name === null || object === null)
            return null;
        parts.unshift(name.text);
        current = object;
    }
    if (current.type === "identifier")
        return [current.text, ...parts];
    if (current.type === "this")
        return ["this", ...parts];
    if (current.type === "base")
        return ["base", ...parts];
    return null;
}
// The eligibility classification, in discover.js's order: parse
// error, purity screen, class-level state, receiver mutation,
// input mutation. The extractor step that closes the JavaScript
// classification joins when the C# extractor lands.
function classifyCSharpFunction(candidate, extractorSource, byName) {
    if (functionParseErrorCSharp(extractorSource) !== null) {
        return { eligible: false, reason: PARSE_ERROR_REASON };
    }
    const screen = checkCSharpPurity(extractorSource);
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
// Finds and classifies every method candidate in one C# source
// file. A path that classifies out of scope (dependency code, a
// test file, not C#) returns that classification with no
// functions, exactly as discoverInSource does.
export function discoverCSharpInSource(path, source, options = {}) {
    const classification = classifyCSharpPath(path);
    if (classification !== null) {
        return { path, classification, functions: [], anonymousCallbacks: 0 };
    }
    const tree = parseCSharp(source);
    const { byNode, byName } = collectClassInfos(tree.rootNode);
    const candidates = collectCandidates(tree.rootNode, byNode);
    const anonymousCallbacks = countAnonymousCallbacks(tree.rootNode);
    const functions = candidates.map((candidate) => {
        const extractorSource = extractorSourceFor(source, candidate);
        const verdict = classifyCSharpFunction(candidate, extractorSource, byName);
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
export function discoverCSharpInTree(files, options = {}) {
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
        const classification = classifyCSharpPath(file?.path);
        if (classification !== null) {
            filesSkipped += 1;
            if (classification === "dependency code")
                dependencyFiles += 1;
            else if (classification === "test file (out of v1 scan scope)")
                testFiles += 1;
            skippedFiles.push({ path: file.path, classification });
            continue;
        }
        const hasCSharpExtension = typeof file?.path === "string" &&
            CSHARP_EXTENSIONS.some((extension) => file.path.toLowerCase().endsWith(extension));
        if (!hasCSharpExtension) {
            filesSkipped += 1;
            unsupportedExtensionFiles += 1;
            unsupportedExtensionSkips.push({
                path: file.path,
                classification: "not a C# file (unsupported extension)",
            });
            continue;
        }
        filesScanned += 1;
        const found = discoverCSharpInSource(file.path, typeof file.source === "string" ? file.source : "", options);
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
        if (skip.classification === "not C#") {
            skippedList.push({ path: skip.path, classification: `${skip.path} (not a C# file)` });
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
