// Deterministic assumption extractor for C#: the C# half of
// src/extractor/extract.js, returning the same ExtractionResult
// shape in the same assumption shape, so the layers above the
// engine (claims, scoring, later the battery) consume a C#
// result exactly as they consume a JavaScript one.
//
//   extractCSharpAssumptions(source) -> result for one method
//   extractAllCSharp(source)         -> results for every method
//                                       in a compilation unit's
//                                       source, in source order
//
// Everything here is a fixed rule over code constructs, read
// from the C# parse tree (src/parser/csharp.js). There is no
// model call, no randomness and no clock read anywhere in this
// path: the same source always produces identical output, entry
// for entry, in a fixed order (catalogue order, then source
// position).
//
// How the machinery maps across from the JavaScript, Python and
// Java extractors:
//
//   - The code view is not needed, for the same reason as in
//     Python and Java: these rules read the parse tree from the
//     start, and the parse already decides what is a string,
//     what is a comment and what is code, so literal text is
//     never read as a construct.
//   - The doc comment is the XML doc comment (the run of ///
//     lines) that stands before the method in its type body.
//     extractAllCSharp attaches it to the method's slice; a
//     single-method source that carries its doc comment gets it
//     read the same way. Discovery's own slices
//     (src/discovery/csharp.js) include the doc comment the
//     same way, so a discovered method's contract reaches these
//     rules intact; a method handed over without its doc
//     comment simply has no contract text: the contract-driven
//     families below then stay silent, exactly as a Python
//     function with no docstring keeps its contract-driven
//     families silent.
//     The XML tags (<summary> and friends) are markup, not
//     contract text, and are stripped before the rules read it.
//   - The purity screen is the C# screen
//     (src/runner/purity-csharp.js), reused unchanged: a method
//     the screen turns away is out of scope here too and gets
//     the same "can't test this yet" result, never a guessed
//     list.
//   - Guard awareness carries over: a construct with a guard
//     that neutralises it (a length check before a division by
//     that length, a sort before a middle read) produces no
//     entry.
//
// Where a JavaScript, Python or Java family has a C# construct
// that means the same thing, the rule keeps the shared rule id
// and input classes (split-constructs, division,
// middle-index-without-sort, leap-year-modulo-four-only,
// year-difference-age, mutates-input). The rest are the Java
// pack's compiled-language families in their C# spellings
// (indexof-substring, substring-surrogate-split,
// character-class-scope, integer-overflow, modulo-sign,
// zero-seeded-max, integer-division,
// division-before-multiplication, math-round-scaling,
// bounded-divisor-loop, length-index-off-by-one,
// integer-parse-for-double, space-only-whitespace-removal) or
// C#'s own, for constructs C# spells its own way: a DateTime
// built by hand with the month stepped by one, a TimeSpan's
// TotalDays read as a calendar day count, a 1-based Month with
// one subtracted out of JavaScript habit, a SortedSet standing
// where first-appearance order was promised, and a cast to int
// read as a rounding. The benchmark record for the C# corpus
// (~/workspace/blindmerge/benchmark/csharp/benchmark.md) notes
// the one Java family with no C# counterpart: string ==
// compares by value in C#, so there is no reference-equality
// rule here, and the truncation cast stands in its place.
//
// Two deliberate choices, recorded so the gate card can judge
// them rather than discover them:
//
//   - The mutates-input rule is contract-driven here (it fires
//     only when the doc comment promises the input is left
//     unchanged), where the JavaScript rule fires on the
//     construct alone. C# code mutates array arguments as an
//     ordinary idiom, so the construct alone is not evidence of
//     a broken assumption; the broken promise is. This is the
//     same reasoning the Python and Java extractors record for
//     their own mutates-input rules.
//   - The division rule lists the empty-array case only:
//     division by a parameter's .Length with no length guard.
//     Division by a caller-supplied scalar is not listed: in
//     C# integer arithmetic a zero scalar divisor throws, so it
//     cannot silently produce the wrong value the way the
//     length case produces a wrong average's divide step, and
//     the PercentOf shape (division before multiplication) is
//     its own family below.
//
// The adapter stage this lands is recorded in
// src/language/csharp.js: the C# adapter object is assembled
// and registered by a later card, when the values and execute
// stages exist; this module is the extract stage it will bind.
import { parseCSharp, parseCSharpMethod, walkCSharp, firstFunctionNodeCSharp, functionParseErrorCSharp, } from "../parser/csharp.js";
import { PARSE_ERROR_REASON } from "../parser/parse.js";
import { checkCSharpPurity } from "../runner/purity-csharp.js";
function field(node, name) {
    return node.childForFieldName(name);
}
function isIdentifier(node, text) {
    return node !== null && node.type === "identifier" &&
        (text === undefined || node.text === text);
}
// The operator token of a binary, assignment or unary
// expression: the one child that is not a named node.
function operatorText(node) {
    const token = node.children.find((child) => !child.isNamed);
    return token !== undefined ? token.text : "";
}
// Parenthesised expressions unwrapped to the expression inside.
function unwrap(node) {
    let current = node;
    while (current.type === "parenthesized_expression") {
        const inner = current.namedChildren[0];
        if (inner === undefined)
            return current;
        current = inner;
    }
    return current;
}
// The integer a literal spells, including a negated literal
// (-2 is a prefix_unary_expression over a literal in this
// grammar) and the integer suffixes (1000L). Null for anything
// else.
function intValue(node) {
    if (node === null)
        return null;
    const target = unwrap(node);
    if (target.type === "integer_literal") {
        const text = target.text.replace(/_/g, "").replace(/[uUlL]+$/, "");
        const value = text.startsWith("0x") || text.startsWith("0X")
            ? Number.parseInt(text, 16)
            : text.startsWith("0b") || text.startsWith("0B")
                ? Number.parseInt(text.slice(2), 2)
                : Number.parseInt(text, 10);
        return Number.isNaN(value) ? null : value;
    }
    if (target.type === "prefix_unary_expression") {
        const operand = target.namedChildren[0] ?? null;
        const inner = intValue(operand);
        if (inner === null)
            return null;
        return operatorText(target) === "-" ? -inner : null;
    }
    return null;
}
// The value of a plain string literal: the joined
// string_literal_content children. Null for anything else,
// including a literal carrying an escape sequence, whose
// spelled value the content nodes do not give plainly; the
// rules that read a separator or a space only ever need the
// plain form.
function stringValue(node) {
    if (node === null)
        return null;
    const target = unwrap(node);
    if (target.type !== "string_literal")
        return null;
    let out = "";
    for (const child of target.namedChildren) {
        if (child.type === "string_literal_content")
            out += child.text;
        else
            return null;
    }
    return out;
}
// The character a character literal spells ('.' gives ".").
// Null for an escaped character, whose value is not the
// spelled text.
function charValue(node) {
    if (node === null)
        return null;
    const target = unwrap(node);
    if (target.type !== "character_literal")
        return null;
    const text = target.text;
    if (text.length === 3 && text.startsWith("'") && text.endsWith("'")) {
        return text.charAt(1);
    }
    return null;
}
// The member chain a member access is built from, root first:
// System.Console.WriteLine gives ["System", "Console",
// "WriteLine"], char.IsDigit gives ["char", "IsDigit"]. The
// root may be a plain name, a predefined type (char, string)
// or this/base; a reach rooted at a call, a creation or any
// other expression has no plain root and returns null.
function memberAccessChain(node) {
    const parts = [];
    let current = node;
    while (current.type === "member_access_expression") {
        const name = field(current, "name");
        const expression = field(current, "expression");
        if (name === null || expression === null)
            return null;
        parts.unshift(name.text);
        current = expression;
    }
    if (current.type === "identifier" ||
        current.type === "predefined_type" ||
        current.type === "this" ||
        current.type === "base") {
        return [current.text, ...parts];
    }
    return null;
}
// The declared type a type node spells, whitespace removed:
// "int[]", "string", "System.DateTime", "List<string>".
function typeText(node) {
    if (node === null)
        return null;
    return node.text.replace(/\s+/g, "");
}
// The scalar a type spelling names, with any namespace,
// generic argument list and nullability marker removed:
// "System.DateTime" reads as "DateTime", "List<string>" as
// "List", "int?" as "int". Array brackets stay: an array type
// is not its element type.
function scalarType(type) {
    if (type === null)
        return null;
    const noGeneric = type.split("<")[0];
    const segments = noGeneric.split(".");
    const last = segments[segments.length - 1];
    return last.replace(/\?$/, "");
}
// The element type of an array type spelling: "string[]"
// gives "string", "int[][]" gives "int[]". Null for a
// non-array type.
function elementType(type) {
    if (type === null || !type.endsWith("[]"))
        return null;
    return type.slice(0, -2);
}
const INT_TYPES = new Set([
    "byte", "sbyte", "short", "ushort", "int", "uint", "long", "ulong", "char",
]);
const FLOAT_TYPES = new Set(["float", "double", "decimal"]);
// The doc text of a method's XML doc comment: the run of ///
// lines standing before the method, each line's marker
// stripped, the XML tags removed (they are markup, not
// contract text), the lines joined with single spaces. Only a
// /// comment is a doc comment; a plain // comment is not a
// contract and is never read as one.
function docCommentNodes(fn) {
    const nodes = [];
    let previous = fn.previousNamedSibling;
    while (previous !== null && previous.type === "comment" &&
        previous.text.startsWith("///")) {
        nodes.unshift(previous);
        previous = previous.previousNamedSibling;
    }
    return nodes;
}
function docTextOf(fn) {
    const lines = docCommentNodes(fn).map((node) => node.text.replace(/^\s*\/\/\//, "").trim());
    return lines.join(" ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}
// The expression an argument node wraps: the argument's last
// named child, which is the value whether or not the argument
// is named (a name colon, when present, comes first).
function argumentExpression(argument) {
    const named = argument.namedChildren;
    return named.length > 0 ? named[named.length - 1] : null;
}
function argumentExpressions(argumentList) {
    if (argumentList === null)
        return [];
    const out = [];
    for (const child of argumentList.namedChildren) {
        if (child.type !== "argument")
            continue;
        const expression = argumentExpression(child);
        if (expression !== null)
            out.push(expression);
    }
    return out;
}
function parseInvocation(node) {
    const fnNode = field(node, "function");
    const args = argumentExpressions(field(node, "arguments"));
    const info = {
        node,
        name: "",
        objectNode: null,
        chain: null,
        args,
    };
    if (fnNode === null)
        return info;
    if (fnNode.type === "member_access_expression") {
        const chain = memberAccessChain(fnNode);
        const nameNode = field(fnNode, "name");
        info.name = nameNode !== null ? nameNode.text : "";
        info.objectNode = field(fnNode, "expression");
        info.chain = chain !== null ? chain.slice(0, -1) : null;
        return info;
    }
    if (fnNode.type === "member_binding_expression") {
        const nameNode = field(fnNode, "name");
        info.name = nameNode !== null ? nameNode.text : "";
        return info;
    }
    if (fnNode.type === "identifier") {
        info.name = fnNode.text;
        info.chain = [];
        return info;
    }
    if (fnNode.type === "generic_name") {
        const nameNode = fnNode.namedChildren[0];
        info.name = nameNode !== undefined ? nameNode.text : "";
        info.chain = [];
        return info;
    }
    return info;
}
// The simple name of a created type: the last dotted segment
// of the type as written, with any type arguments cut away.
function createdTypeName(node) {
    const type = field(node, "type");
    if (type === null)
        return null;
    const text = type.text.split("<")[0].trim();
    const segments = text.split(".");
    const last = segments[segments.length - 1];
    return last === "" ? null : last;
}
// The declared return type of a method: the type node standing
// before the method's name, skipping modifiers. Null when it
// cannot be read.
function returnTypeOf(fn) {
    const nameNode = field(fn, "name");
    let result = null;
    for (const child of fn.namedChildren) {
        if (nameNode !== null && child === nameNode)
            break;
        if (child.type !== "modifier")
            result = typeText(child);
    }
    return result;
}
function collectContext(name, fn, doc) {
    const params = [];
    const parameters = field(fn, "parameters");
    if (parameters !== null) {
        for (const child of parameters.namedChildren) {
            if (child.type !== "parameter")
                continue;
            const paramName = field(child, "name");
            if (paramName !== null) {
                params.push({ name: paramName.text, type: typeText(field(child, "type")) });
            }
        }
    }
    const ctx = {
        name,
        params,
        paramNames: new Set(params.map((param) => param.name)),
        types: new Map(params.map((param) => [param.name, param.type])),
        locals: [],
        returnType: returnTypeOf(fn),
        doc,
        docLower: doc.toLowerCase(),
        fn,
        invocations: [],
        binaries: [],
        assignments: [],
        elementAccesses: [],
        memberAccesses: [],
        creations: [],
        ifs: [],
        fors: [],
        loopVarArrays: new Map(),
        nodesByType: new Map(),
    };
    walkCSharp(fn, (node) => {
        const bucket = ctx.nodesByType.get(node.type);
        if (bucket !== undefined)
            bucket.push(node);
        else
            ctx.nodesByType.set(node.type, [node]);
        switch (node.type) {
            case "invocation_expression":
                ctx.invocations.push(parseInvocation(node));
                break;
            case "binary_expression": {
                const left = field(node, "left");
                const right = field(node, "right");
                if (left !== null && right !== null) {
                    ctx.binaries.push({ node, operator: operatorText(node), left, right });
                }
                break;
            }
            case "assignment_expression": {
                const left = field(node, "left");
                const right = field(node, "right");
                if (left !== null && right !== null) {
                    ctx.assignments.push({ node, operator: operatorText(node), left, right });
                }
                break;
            }
            case "element_access_expression": {
                const array = field(node, "expression");
                const bracketed = node.namedChildren.find((child) => child.type === "bracketed_argument_list");
                const index = bracketed !== undefined
                    ? argumentExpressions(bracketed)[0] ?? null
                    : null;
                if (array !== null && index !== null) {
                    ctx.elementAccesses.push({ node, array, index });
                }
                break;
            }
            case "member_access_expression": {
                const nameNode = field(node, "name");
                if (nameNode !== null) {
                    const chain = memberAccessChain(node);
                    ctx.memberAccesses.push({
                        node,
                        name: nameNode.text,
                        objectNode: field(node, "expression"),
                        chain: chain !== null ? chain.slice(0, -1) : null,
                    });
                }
                break;
            }
            case "object_creation_expression": {
                ctx.creations.push({
                    node,
                    typeName: createdTypeName(node),
                    args: argumentExpressions(field(node, "arguments")),
                });
                break;
            }
            case "variable_declaration": {
                const declaredType = typeText(field(node, "type"));
                for (const declarator of node.namedChildren) {
                    if (declarator.type !== "variable_declarator")
                        continue;
                    const localName = field(declarator, "name");
                    if (localName === null)
                        continue;
                    const valueNode = declarator.namedChildren.find((child) => child !== localName) ?? null;
                    const info = { name: localName.text, type: declaredType, valueNode };
                    ctx.locals.push(info);
                    ctx.types.set(info.name, info.type);
                }
                break;
            }
            case "foreach_statement": {
                const varNode = field(node, "left");
                const iterated = field(node, "right");
                if (varNode !== null && varNode.type === "identifier") {
                    ctx.types.set(varNode.text, typeText(field(node, "type")));
                    if (iterated !== null && iterated.type === "identifier") {
                        ctx.loopVarArrays.set(varNode.text, iterated.text);
                    }
                }
                break;
            }
            case "if_statement":
                ctx.ifs.push(node);
                break;
            case "for_statement":
                ctx.fors.push(node);
                break;
            default:
                break;
        }
    });
    return ctx;
}
// ---------------------------------------------------------------------------
// Type reading
// ---------------------------------------------------------------------------
// The declared type of an expression, where the extractor can
// read it from the method's own declarations and a small set of
// framework member spellings whose result types are fixed. Null
// when the type cannot be read: the rules that need a type stay
// silent rather than guess.
function typeOf(ctx, node) {
    if (node === null)
        return null;
    const target = unwrap(node);
    switch (target.type) {
        case "identifier":
            return ctx.types.get(target.text) ?? null;
        case "string_literal":
        case "interpolated_string_expression":
            return "string";
        case "character_literal":
            return "char";
        case "integer_literal":
            return "int";
        case "real_literal":
            return "double";
        case "boolean_literal":
            return "bool";
        case "element_access_expression": {
            const array = field(target, "expression");
            return elementType(typeOf(ctx, array));
        }
        case "member_access_expression": {
            const member = field(target, "name");
            if (member === null)
                return null;
            switch (member.text) {
                case "Length":
                case "Count":
                case "Year":
                case "Month":
                case "Day":
                case "Hour":
                case "Minute":
                case "Second":
                    return "int";
                case "TotalDays":
                case "TotalHours":
                case "TotalMinutes":
                case "TotalSeconds":
                case "TotalMilliseconds":
                    return "double";
                default:
                    return null;
            }
        }
        case "cast_expression":
            return typeText(field(target, "type"));
        case "object_creation_expression":
            return createdTypeName(target);
        case "invocation_expression": {
            const invocation = parseInvocation(target);
            const tail = invocation.chain !== null && invocation.chain.length > 0
                ? invocation.chain[invocation.chain.length - 1]
                : null;
            switch (invocation.name) {
                case "IndexOf":
                case "LastIndexOf":
                    return "int";
                case "Substring":
                case "ToString":
                    return "string";
                case "Parse":
                    if (tail === "int" || tail === "Int32")
                        return "int";
                    if (tail === "long" || tail === "Int64")
                        return "long";
                    if (tail === "double" || tail === "Double")
                        return "double";
                    return null;
                case "Round":
                case "Floor":
                case "Ceiling":
                    return tail === "Math" ? "double" : null;
                default:
                    return null;
            }
        }
        case "binary_expression": {
            const left = field(target, "left");
            const right = field(target, "right");
            const leftType = scalarType(typeOf(ctx, left));
            const rightType = scalarType(typeOf(ctx, right));
            if (leftType === "string" || rightType === "string") {
                return operatorText(target) === "+" ? "string" : null;
            }
            if (leftType !== null && FLOAT_TYPES.has(leftType))
                return leftType;
            if (rightType !== null && FLOAT_TYPES.has(rightType))
                return rightType;
            if (leftType !== null && INT_TYPES.has(leftType))
                return leftType;
            if (rightType !== null && INT_TYPES.has(rightType))
                return rightType;
            return null;
        }
        default:
            return null;
    }
}
function isIntTyped(ctx, node) {
    const type = scalarType(typeOf(ctx, node));
    return type !== null && INT_TYPES.has(type);
}
// Is this node inside a loop body within the method?
function isInsideLoop(ctx, node) {
    let current = node.parent;
    while (current !== null && current !== ctx.fn) {
        if (current.type === "for_statement" ||
            current.type === "foreach_statement" ||
            current.type === "while_statement" ||
            current.type === "do_statement") {
            return true;
        }
        current = current.parent;
    }
    return false;
}
// ---------------------------------------------------------------------------
// Guard helpers
// ---------------------------------------------------------------------------
function conditionHasReturn(ifNode) {
    const consequence = field(ifNode, "consequence");
    if (consequence === null)
        return false;
    let hasReturn = false;
    walkCSharp(consequence, (node) => {
        if (node.type === "return_statement")
            hasReturn = true;
    });
    return hasReturn;
}
function normalisedText(node) {
    return node.text.replace(/\s+/g, "");
}
// Does an if before `position` guard the named value against
// being empty, with a return in its consequence? The condition
// spellings are the ones a guard is written in: `x.Length == 0`,
// `0 == x.Length`, `x.Length < 1`, `x.Length < 2` (which returns
// for the empty case too, and for the one-element case a read
// of index 1 would meet). Positions are the parse's own, shared
// by every construct collected from the same source.
function hasLengthGuardBefore(ctx, position, target) {
    const spellings = new Set([
        `${target}.Length==0`,
        `0==${target}.Length`,
        `${target}.Length<1`,
        `${target}.Length<2`,
        `${target}.Length<=0`,
    ]);
    for (const ifNode of ctx.ifs) {
        if (ifNode.startIndex >= position)
            continue;
        const condition = field(ifNode, "condition");
        if (condition === null)
            continue;
        if (!spellings.has(normalisedText(condition)))
            continue;
        if (conditionHasReturn(ifNode))
            return true;
    }
    return false;
}
// Does an if before `position` guard the named index variable
// against the not-found value, with a return in its consequence?
// The spellings: `i == -1`, `i < 0`, `-1 == i`.
function hasIndexGuardBefore(ctx, position, target) {
    const spellings = new Set([
        `${target}==-1`,
        `${target}<0`,
        `-1==${target}`,
    ]);
    for (const ifNode of ctx.ifs) {
        if (ifNode.startIndex >= position)
            continue;
        const condition = field(ifNode, "condition");
        if (condition === null)
            continue;
        if (!spellings.has(normalisedText(condition)))
            continue;
        if (conditionHasReturn(ifNode))
            return true;
    }
    return false;
}
// Is this read of the named value guarded by standing inside
// the consequence of an if whose condition promises the value
// is long enough (`x.Length > 1`, `x.Length >= 2`)?
function isInsideLengthPromise(ctx, node, target) {
    const spellings = new Set([`${target}.Length>1`, `${target}.Length>=2`]);
    let current = node.parent;
    while (current !== null && current !== ctx.fn) {
        if (current.type === "if_statement") {
            const consequence = field(current, "consequence");
            const condition = field(current, "condition");
            if (consequence !== null && condition !== null && spellings.has(normalisedText(condition))) {
                let inside = false;
                walkCSharp(consequence, (candidate) => {
                    if (candidate === node)
                        inside = true;
                });
                if (inside)
                    return true;
            }
        }
        current = current.parent;
    }
    return false;
}
// The local a value is stored into directly, when it is stored
// directly: the variable declarator whose value is this node,
// or the identifier an assignment expression assigns this node
// to.
function storedAs(ctx, node) {
    for (const local of ctx.locals) {
        if (local.valueNode === node)
            return local.name;
    }
    for (const assignment of ctx.assignments) {
        if (assignment.right === node && assignment.left.type === "identifier") {
            return assignment.left.text;
        }
    }
    return null;
}
function splitCalls(ctx) {
    const out = [];
    for (const invocation of ctx.invocations) {
        if (invocation.name !== "Split" || invocation.args.length === 0)
            continue;
        const separator = charValue(invocation.args[0]) ?? stringValue(invocation.args[0]);
        if (separator === null)
            continue;
        out.push({ invocation, separator, storedAs: storedAs(ctx, invocation.node) });
    }
    return out;
}
// Is this node the split call itself, or the variable its
// result was stored into?
function isSplitResult(node, split) {
    if (node === null)
        return false;
    if (node === split.invocation.node)
        return true;
    return split.storedAs !== null && isIdentifier(node, split.storedAs);
}
const RULES = [
    {
        // Mirrors the JavaScript, Python and Java split-constructs
        // family: the space branches (a counted split, and a fixed
        // part read) and the dot branch (a fixed segment read as
        // the extension).
        ruleId: "split-constructs",
        detect(ctx) {
            const out = [];
            for (const split of splitCalls(ctx)) {
                if (split.separator === " ") {
                    // Counted: the split result's .Length is the value the
                    // method hands back, directly in a return or through
                    // the variable a return returns whole. A .Length read
                    // in a guard condition is a check, not a count, and
                    // stays silent.
                    const counted = ctx.memberAccesses.some((access) => {
                        if (access.name !== "Length")
                            return false;
                        if (!isSplitResult(access.objectNode, split))
                            return false;
                        let current = access.node;
                        while (current !== null && current !== ctx.fn) {
                            if (current.type === "return_statement")
                                return true;
                            if (current.type === "variable_declarator") {
                                const nameNode = field(current, "name");
                                if (nameNode === null)
                                    return false;
                                const stored = nameNode.text;
                                return (ctx.nodesByType.get("return_statement") ?? []).some((returnNode) => {
                                    const expression = returnNode.namedChildren[0];
                                    return expression !== undefined &&
                                        isIdentifier(unwrap(expression), stored);
                                });
                            }
                            current = current.parent;
                        }
                        return false;
                    });
                    if (counted) {
                        const construct = "the length of a .Split(' ') result";
                        out.push({ inputClass: "empty-text", construct, assumption: "Assumes splitting any text on a space yields at least one word, so empty text still counts as a word", breakingInput: "Empty text" });
                        out.push({ inputClass: "repeated-spaces", construct, assumption: "Assumes words are separated by exactly one space, so a repeated space never creates an empty word that gets counted", breakingInput: "Text with two spaces in a row" });
                    }
                    // A fixed part read past the first: parts[1].
                    const read = ctx.elementAccesses.find((access) => isSplitResult(access.array, split) &&
                        (intValue(access.index) ?? 0) >= 1);
                    if (read !== undefined) {
                        const guarded = split.storedAs !== null &&
                            (hasLengthGuardBefore(ctx, read.node.startIndex, split.storedAs) ||
                                isInsideLengthPromise(ctx, read.node, split.storedAs));
                        if (!guarded) {
                            out.push({ inputClass: "missing-second-part", construct: "a fixed part of a .Split(' ') result read with no length check", assumption: "Assumes the text always has at least two space-separated parts, so reading the second part is always safe", breakingInput: "Text with fewer than two parts, such as a single word" });
                        }
                    }
                }
                else if (split.separator === ".") {
                    const read = ctx.elementAccesses.some((access) => isSplitResult(access.array, split) && intValue(access.index) === 1);
                    if (read) {
                        const construct = ".Split('.')[1]";
                        out.push({ inputClass: "multiple-dots", construct, assumption: "Assumes a name contains exactly one dot, so the segment after the first dot is the extension", breakingInput: "A name with several dots, such as archive.tar.gz" });
                        out.push({ inputClass: "no-dot", construct, assumption: "Assumes a name always contains a dot, so index 1 always holds an extension", breakingInput: "A name with no dot at all" });
                        out.push({ inputClass: "dotfile", construct, assumption: "Assumes a dot at the start of a name is a separator like any other, so a dotfile has an extension after its first dot", breakingInput: "A dotfile such as .gitignore" });
                    }
                }
            }
            return out;
        },
    },
    {
        // The extension family in its usual C# spelling: the
        // segment after a separator found with IndexOf, cut with
        // Substring. IndexOf finds the FIRST separator, and
        // returns -1 when there is none, so the cut is wrong twice
        // over; LastIndexOf fixes the first fault and keeps the
        // second.
        ruleId: "indexof-substring",
        detect(ctx) {
            const out = [];
            for (const invocation of ctx.invocations) {
                if (invocation.name !== "Substring" || invocation.args.length !== 1)
                    continue;
                const arg = unwrap(invocation.args[0]);
                if (arg.type !== "binary_expression" || operatorText(arg) !== "+")
                    continue;
                const sides = [field(arg, "left"), field(arg, "right")];
                const plus = sides.find((side) => intValue(side) === 1);
                if (plus === undefined)
                    continue;
                // The finder call, spelled inline in the cut
                // (Substring(x.IndexOf('.') + 1)) or stored first
                // (int i = x.IndexOf('.'); Substring(i + 1)). A stored
                // result can be guarded; an inline one cannot have been
                // checked before the cut.
                let finderInfo = null;
                let finderVar = null;
                for (const side of sides) {
                    if (side === null)
                        continue;
                    const target = unwrap(side);
                    if (target.type === "invocation_expression") {
                        finderInfo = parseInvocation(target);
                        finderVar = storedAs(ctx, target);
                        break;
                    }
                    if (target.type === "identifier") {
                        const local = ctx.locals.find((candidate) => candidate.name === target.text);
                        if (local !== undefined && local.valueNode !== null &&
                            unwrap(local.valueNode).type === "invocation_expression") {
                            finderInfo = parseInvocation(unwrap(local.valueNode));
                            finderVar = target.text;
                            break;
                        }
                    }
                }
                if (finderInfo === null)
                    continue;
                if (finderInfo.name !== "IndexOf" && finderInfo.name !== "LastIndexOf")
                    continue;
                if (finderInfo.args.length === 0)
                    continue;
                const separator = charValue(finderInfo.args[0]) ?? stringValue(finderInfo.args[0]);
                if (separator === null || separator.length !== 1)
                    continue;
                const guarded = finderVar !== null &&
                    hasIndexGuardBefore(ctx, invocation.node.startIndex, finderVar);
                const construct = `Substring(${finderInfo.name}('${separator}') + 1)`;
                if (separator === ".") {
                    if (finderInfo.name === "IndexOf") {
                        out.push({ inputClass: "multiple-dots", construct, assumption: "Assumes a name contains exactly one dot, so the text after the first dot is the extension", breakingInput: "A name with several dots, such as archive.tar.gz" });
                    }
                    if (!guarded) {
                        out.push({ inputClass: "no-extension", construct, assumption: "Assumes a name always contains a dot, so the search for it always finds one and the cut never starts from the beginning of the name", breakingInput: "A name with no dot at all" });
                    }
                }
                else if (separator === "@") {
                    if (!guarded) {
                        out.push({ inputClass: "missing-at-sign", construct, assumption: "Assumes the address always contains an \"@\", so the search for it always finds one and the cut never starts from the beginning of the address", breakingInput: "An address with no \"@\" in it" });
                    }
                }
            }
            return out;
        },
    },
    {
        // C#'s own spelling of the Java substring family: a
        // Substring cut at a caller-supplied length can land
        // between the two halves of a surrogate pair, splitting a
        // character the length counted as one (C# strings are
        // UTF-16). A cut counted in text elements or runes is the
        // silencing shape.
        ruleId: "substring-surrogate-split",
        detect(ctx) {
            const codePointAware = ctx.invocations.some((invocation) => invocation.name === "GetTextElementEnumerator" ||
                invocation.name === "EnumerateRunes" ||
                (invocation.chain !== null &&
                    (invocation.chain.includes("StringInfo") || invocation.chain.includes("Rune"))));
            if (codePointAware)
                return [];
            for (const invocation of ctx.invocations) {
                if (invocation.name !== "Substring" || invocation.args.length !== 2)
                    continue;
                const end = invocation.args[1];
                if (end === undefined)
                    continue;
                // A cut whose end is the text's own length cannot split
                // anything; a cut positioned by a found separator lands
                // on a character boundary by construction.
                let derived = false;
                walkCSharp(end, (node) => {
                    if (node.type === "invocation_expression") {
                        const inner = parseInvocation(node);
                        if (inner.name === "IndexOf" || inner.name === "LastIndexOf") {
                            derived = true;
                        }
                    }
                    if (node.type === "member_access_expression") {
                        const member = field(node, "name");
                        if (member !== null && member.text === "Length")
                            derived = true;
                    }
                });
                if (derived)
                    continue;
                if (unwrap(end).type !== "identifier" && intValue(end) === null)
                    continue;
                if (intValue(end) !== null)
                    continue;
                return [
                    { inputClass: "surrogate-pair-split", construct: "Substring(0, a caller-supplied length)", assumption: "Assumes every character takes one position, so cutting the text at the given length never lands inside a character", breakingInput: "Text holding a character outside the basic multilingual plane, such as an emoji, at the cut point" },
                ];
            }
            return [];
        },
    },
    {
        // The Java character-class family in C# spelling:
        // char.IsDigit accepts every Unicode decimal digit,
        // against a contract that promises ASCII digits only.
        // Contract-driven: the construct alone is a legitimate
        // digit test.
        ruleId: "character-class-scope",
        detect(ctx) {
            if (!/ascii/.test(ctx.docLower))
                return [];
            const found = ctx.invocations.some((invocation) => {
                if (invocation.name !== "IsDigit" || invocation.chain === null)
                    return false;
                const tail = invocation.chain[invocation.chain.length - 1];
                return tail === "char" || tail === "Char";
            });
            if (!found)
                return [];
            return [
                { inputClass: "non-ascii-digits", construct: "char.IsDigit(...) as the digit test", assumption: "Assumes every character IsDigit accepts is one of the ASCII digits 0 to 9, so the test reads only those as digits", breakingInput: "A digit from another script, such as an Arabic-Indic digit" },
            ];
        },
    },
    {
        ruleId: "leap-year-modulo-four-only",
        detect(ctx) {
            const isMod = (node, divisor) => {
                const target = unwrap(node);
                return target.type === "binary_expression" && operatorText(target) === "%" &&
                    intValue(field(target, "right")) === divisor;
            };
            const modFourEqualsZero = ctx.binaries.some((binary) => binary.operator === "==" &&
                ((isMod(binary.left, 4) && intValue(binary.right) === 0) ||
                    (isMod(binary.right, 4) && intValue(binary.left) === 0)));
            if (!modFourEqualsZero)
                return [];
            const hasCenturyTerm = ctx.binaries.some((binary) => binary.operator === "%" &&
                (intValue(binary.right) === 100 || intValue(binary.right) === 400));
            if (hasCenturyTerm)
                return [];
            return [
                { inputClass: "century-rule", construct: "% 4 == 0 with no % 100 or % 400 check", assumption: "Assumes divisibility by 4 is the whole leap-year rule, so century years follow the same rule as other years", breakingInput: "A century year such as 1900 or 2100" },
            ];
        },
    },
    {
        // Division by a parameter's length: the empty case,
        // guard-aware. The class is the shared division family's
        // empty case in its array spelling.
        ruleId: "division",
        detect(ctx) {
            const out = [];
            for (const binary of ctx.binaries) {
                if (binary.operator !== "/")
                    continue;
                const right = unwrap(binary.right);
                if (right.type !== "member_access_expression")
                    continue;
                const member = field(right, "name");
                const object = field(right, "expression");
                if (member === null || member.text !== "Length")
                    continue;
                if (!isIdentifier(object) || !ctx.paramNames.has(object.text))
                    continue;
                if (hasLengthGuardBefore(ctx, binary.node.startIndex, object.text))
                    continue;
                out.push({
                    inputClass: "empty-array",
                    construct: `division by ${object.text}.Length`,
                    assumption: `Assumes ${object.text} is never empty, so dividing by its length never divides by zero`,
                    breakingInput: "An empty array",
                });
            }
            return out;
        },
    },
    {
        // The Java integer-overflow family in C# spelling: an int
        // accumulator overflows where the same code in a long does
        // not, because int inputs summed or multiplied in a loop
        // pass the int range quickly (C# integer arithmetic wraps
        // by default). The type is the evidence: a long accumulator
        // over int values is the silencing shape.
        ruleId: "integer-overflow",
        detect(ctx) {
            const out = [];
            for (const assignment of ctx.assignments) {
                if (assignment.left.type !== "identifier")
                    continue;
                const name = assignment.left.text;
                if (scalarType(ctx.types.get(name) ?? null) !== "int")
                    continue;
                if (!isInsideLoop(ctx, assignment.node))
                    continue;
                const accumulates = (operator) => {
                    if (assignment.operator === `${operator}=`)
                        return true;
                    if (assignment.operator !== "=")
                        return false;
                    const right = unwrap(assignment.right);
                    return right.type === "binary_expression" && operatorText(right) === operator &&
                        (isIdentifier(unwrap(field(right, "left") ?? right), name) ||
                            isIdentifier(unwrap(field(right, "right") ?? right), name));
                };
                if (accumulates("+")) {
                    out.push({ inputClass: "sum-overflow", construct: "an int variable accumulated with + in a loop", assumption: "Assumes the running total stays inside the int range, so adding every value gives the true total", breakingInput: "Values whose total passes the int range, such as two values near 2,000,000,000" });
                }
                if (accumulates("*")) {
                    out.push({ inputClass: "int-overflow", construct: "an int variable accumulated with * in a loop", assumption: "Assumes the running product stays inside the int range, so multiplying every factor gives the true product", breakingInput: "A product that passes the int range, such as 13! and above for a factorial" });
                }
            }
            return out;
        },
    },
    {
        // The Java modulo-sign family in C# spelling: the
        // remainder of a negative number is negative in C#, so
        // x % 2 == 1 is false for every negative odd x. Comparing
        // against zero is sign-safe and stays silent.
        ruleId: "modulo-sign",
        detect(ctx) {
            for (const binary of ctx.binaries) {
                if (binary.operator !== "==")
                    continue;
                const sides = [
                    [binary.left, binary.right],
                    [binary.right, binary.left],
                ];
                for (const [modSide, literalSide] of sides) {
                    const mod = unwrap(modSide);
                    if (mod.type !== "binary_expression" || operatorText(mod) !== "%")
                        continue;
                    const divisor = intValue(field(mod, "right"));
                    const remainder = intValue(literalSide);
                    if (divisor !== null && divisor > 0 && remainder !== null && remainder > 0) {
                        return [
                            { inputClass: "negative-modulo", construct: "% compared equal to a positive remainder", assumption: "Assumes the remainder of a division is never negative, so a value with the given remainder always compares equal to it", breakingInput: "A negative value with that remainder, such as -3 for % 2 == 1" },
                        ];
                    }
                }
            }
            return [];
        },
    },
    {
        // The Java zero-seeded-maximum family in C# spelling: a
        // maximum seeded with the literal 0 rather than with the
        // first element or the smallest value, so an array whose
        // values are all below the seed returns the seed, which is
        // not in the array at all.
        ruleId: "zero-seeded-max",
        detect(ctx) {
            for (const local of ctx.locals) {
                const localType = scalarType(local.type);
                if (localType !== "int" && localType !== "long")
                    continue;
                if (intValue(local.valueNode) !== 0)
                    continue;
                const name = local.name;
                const compared = ctx.binaries.some((binary) => {
                    if (binary.operator !== ">")
                        return false;
                    const sides = [
                        [binary.left, binary.right],
                        [binary.right, binary.left],
                    ];
                    return sides.some(([seedSide, otherSide]) => {
                        if (!isIdentifier(unwrap(seedSide), name))
                            return false;
                        const other = unwrap(otherSide);
                        if (other.type === "element_access_expression") {
                            const array = field(other, "expression");
                            return isIdentifier(array) && ctx.paramNames.has(array.text);
                        }
                        if (other.type === "identifier") {
                            return ctx.loopVarArrays.has(other.text);
                        }
                        return false;
                    });
                });
                if (!compared)
                    continue;
                const assigned = ctx.assignments.some((assignment) => isIdentifier(assignment.left, name) && assignment.operator === "=");
                if (!assigned)
                    continue;
                return [
                    { inputClass: "all-negative-input", construct: "a maximum variable initialised to 0", assumption: "Assumes at least one value in the array is greater than zero, so the seed is always beaten by a real element", breakingInput: "An array whose values are all negative" },
                ];
            }
            return [];
        },
    },
    {
        ruleId: "middle-index-without-sort",
        detect(ctx) {
            const hasSort = ctx.invocations.some((invocation) => invocation.name === "Sort");
            if (hasSort)
                return [];
            const found = ctx.elementAccesses.some((access) => {
                if (!isIdentifier(access.array) || !ctx.paramNames.has(access.array.text))
                    return false;
                // The middle index, spelled directly or through a
                // variable: numbers[numbers.Length / 2], or
                // mid = numbers.Length / 2 then numbers[mid].
                let index = unwrap(access.index);
                if (index.type === "identifier") {
                    const local = ctx.locals.find((candidate) => candidate.name === index.text);
                    if (local === undefined || local.valueNode === null)
                        return false;
                    index = unwrap(local.valueNode);
                }
                if (index.type !== "binary_expression" || operatorText(index) !== "/")
                    return false;
                if (intValue(field(index, "right")) !== 2)
                    return false;
                const left = unwrap(field(index, "left") ?? index);
                return left.type === "member_access_expression" &&
                    (field(left, "name")?.text ?? "") === "Length" &&
                    isIdentifier(field(left, "expression"), access.array.text);
            });
            if (!found)
                return [];
            const construct = "the element at Length / 2 returned with no sort";
            return [
                { inputClass: "unsorted-input", construct, assumption: "Assumes the array arrives already sorted, so the middle element is the median", breakingInput: "An unsorted array, such as [3, 1, 2]" },
                { inputClass: "even-length", construct, assumption: "Assumes the array always has odd length, so there is always a single middle element", breakingInput: "An array with even length, such as [1, 2, 3, 4]" },
            ];
        },
    },
    {
        // The Java integer-division family in C# spelling: a
        // division carried out in integer arithmetic inside a
        // method that returns a floating-point result, so the
        // fraction is cut away before the result is widened. An
        // integer return type makes the same division the
        // documented behaviour and stays silent.
        ruleId: "integer-division",
        detect(ctx) {
            const returnType = scalarType(ctx.returnType);
            if (returnType === null || !FLOAT_TYPES.has(returnType))
                return [];
            // The division must be the returned value's own
            // arithmetic: inside a return expression, or stored into
            // a variable a return hands back as a value. A division
            // that only computes an index (a median's mid) never
            // reaches the result and stays silent.
            const flowsToReturn = (division) => {
                let current = division;
                while (current !== null && current !== ctx.fn) {
                    if (current.type === "return_statement")
                        return true;
                    if (current.type === "variable_declarator") {
                        const nameNode = field(current, "name");
                        if (nameNode === null)
                            return false;
                        const stored = nameNode.text;
                        return (ctx.nodesByType.get("return_statement") ?? []).some((returnNode) => {
                            let flows = false;
                            walkCSharp(returnNode, (candidate) => {
                                if (!isIdentifier(candidate, stored))
                                    return;
                                // The variable reaches the result as a value
                                // when nothing between it and the return reads
                                // it as an index or an element path instead.
                                let up = candidate.parent;
                                let asValue = true;
                                while (up !== null && up !== returnNode) {
                                    if (up.type === "element_access_expression")
                                        asValue = false;
                                    up = up.parent;
                                }
                                if (asValue)
                                    flows = true;
                            });
                            return flows;
                        });
                    }
                    current = current.parent;
                }
                return false;
            };
            const found = ctx.binaries.some((binary) => binary.operator === "/" &&
                isIntTyped(ctx, binary.left) && isIntTyped(ctx, binary.right) &&
                flowsToReturn(binary.node));
            if (!found)
                return [];
            return [
                { inputClass: "integer-division", construct: "a division of two integer values in a method returning a floating-point result", assumption: "Assumes the division keeps its fraction, so the returned value is the exact quotient", breakingInput: "Operands whose quotient is not a whole number, such as 9 / 5 in a temperature conversion" },
            ];
        },
    },
    {
        // The Java division-before-multiplication family in C#
        // spelling: part / total * 100 reads left to right, so the
        // integer division happens first and cuts the fraction
        // away before the multiplication can scale it.
        ruleId: "division-before-multiplication",
        detect(ctx) {
            const found = ctx.binaries.some((binary) => {
                if (binary.operator !== "*")
                    return false;
                const left = unwrap(binary.left);
                if (left.type !== "binary_expression" || operatorText(left) !== "/")
                    return false;
                const dividend = field(left, "left");
                const divisor = field(left, "right");
                return dividend !== null && divisor !== null &&
                    isIntTyped(ctx, dividend) && isIntTyped(ctx, divisor);
            });
            if (!found)
                return [];
            return [
                { inputClass: "division-before-multiplication", construct: "a division written before a multiplication over integer values", assumption: "Assumes the multiplication happens before the division, so the fraction survives to be scaled", breakingInput: "A part smaller than the total, such as 1 of 4, which divides to 0 before the multiplication" },
            ];
        },
    },
    {
        // The Java scaled-rounding family in C# spelling:
        // Math.Round over a value scaled by 100 cannot see the
        // true halfway cases, because most two-place decimals have
        // no exact binary representation, so a value that is
        // exactly halfway in decimal is slightly under in binary
        // and rounds down.
        ruleId: "math-round-scaling",
        detect(ctx) {
            const found = ctx.invocations.some((invocation) => {
                if (invocation.name !== "Round" || invocation.chain === null)
                    return false;
                if (invocation.chain[invocation.chain.length - 1] !== "Math")
                    return false;
                const arg = invocation.args[0];
                if (arg === undefined)
                    return false;
                const target = unwrap(arg);
                if (target.type !== "binary_expression" || operatorText(target) !== "*")
                    return false;
                const sides = [field(target, "left"), field(target, "right")];
                return sides.some((side) => {
                    const value = intValue(side);
                    return value === 10 || value === 100 || value === 1000;
                });
            });
            if (!found)
                return [];
            return [
                { inputClass: "floating-point-halfway", construct: "Math.Round(value * 100) as a two-decimal rounding", assumption: "Assumes a decimal halfway value is represented exactly, so the scaled value rounds the way the decimal reads", breakingInput: "A halfway value such as 1.005, whose binary form is slightly under the half" },
            ];
        },
    },
    {
        // The Java bounded-divisor-loop family in C# spelling: a
        // divisor loop bounded by a constant rather than by the
        // value itself or its square root, so divisors past the
        // bound are never tried.
        ruleId: "bounded-divisor-loop",
        detect(ctx) {
            for (const forNode of ctx.fors) {
                const condition = field(forNode, "condition");
                const body = field(forNode, "body");
                if (condition === null || body === null)
                    continue;
                let loopVar = null;
                const init = forNode.namedChildren[0];
                if (init !== undefined) {
                    walkCSharp(init, (node) => {
                        if (loopVar !== null)
                            return;
                        if (node.type === "variable_declarator") {
                            const declaratorName = field(node, "name");
                            if (declaratorName !== null)
                                loopVar = declaratorName.text;
                        }
                        else if (node.type === "assignment_expression") {
                            const left = field(node, "left");
                            if (left !== null && left.type === "identifier")
                                loopVar = left.text;
                        }
                    });
                }
                if (loopVar === null)
                    continue;
                const bound = unwrap(condition);
                if (bound.type !== "binary_expression")
                    continue;
                const operator = operatorText(bound);
                if (operator !== "<=" && operator !== "<")
                    continue;
                const sides = [field(bound, "left"), field(bound, "right")];
                const varSide = sides.find((side) => isIdentifier(side !== null ? unwrap(side) : null, loopVar));
                const literalSide = sides.find((side) => intValue(side) !== null);
                if (varSide === undefined || literalSide === undefined)
                    continue;
                let triesDivisors = false;
                walkCSharp(body, (node) => {
                    if (node.type !== "binary_expression" || operatorText(node) !== "%")
                        return;
                    const left = field(node, "left");
                    const right = field(node, "right");
                    if (isIdentifier(left !== null ? unwrap(left) : null, loopVar) ||
                        isIdentifier(right !== null ? unwrap(right) : null, loopVar)) {
                        triesDivisors = true;
                    }
                });
                if (!triesDivisors)
                    continue;
                return [
                    { inputClass: "incomplete-divisor-check", construct: "a divisor loop bounded by a constant", assumption: "Assumes every divisor worth trying is at or below the constant bound, so no divisor past it can divide the value", breakingInput: "A composite value whose smallest divisor is past the bound, such as 25 with a bound of 3" },
                ];
            }
            return [];
        },
    },
    {
        // Mirrors the Python and Java year-difference-age family:
        // an age read as the difference of the two years alone,
        // with no month and day comparison. A month or day read
        // anywhere in the method is the silencing shape.
        ruleId: "year-difference-age",
        detect(ctx) {
            if (!/\bage\b/.test(ctx.docLower))
                return [];
            const adjusts = ctx.memberAccesses.some((access) => access.name === "Month" || access.name === "Day");
            if (adjusts)
                return [];
            const isYearRead = (node) => {
                const target = unwrap(node);
                return target.type === "member_access_expression" &&
                    (field(target, "name")?.text ?? "") === "Year";
            };
            const found = ctx.binaries.some((binary) => binary.operator === "-" && isYearRead(binary.left) && isYearRead(binary.right));
            if (!found)
                return [];
            return [
                { inputClass: "birthday-boundary", construct: "one date's year minus another's, with no month or day read", assumption: "Assumes the birthday has already happened by the given date every year, so the difference of the years is the age in whole years", breakingInput: "A date before the birthday in the current year" },
            ];
        },
    },
    {
        // C#'s own family: a DateTime built by hand with the month
        // stepped by one keeps the day of the month, so a date at
        // the end of a longer month throws when the target month
        // is shorter, and December steps to a thirteenth month.
        // DateTime.AddMonths clamps instead and is the silencing
        // shape.
        ruleId: "datetime-month-add",
        detect(ctx) {
            const found = ctx.creations.some((creation) => {
                if (creation.typeName !== "DateTime" || creation.args.length !== 3)
                    return false;
                return creation.args.some((arg) => {
                    const target = unwrap(arg);
                    if (target.type !== "binary_expression" || operatorText(target) !== "+")
                        return false;
                    const sides = [field(target, "left"), field(target, "right")];
                    const hasOne = sides.some((side) => intValue(side) === 1);
                    const hasMonth = sides.some((side) => {
                        if (side === null)
                            return false;
                        const sideTarget = unwrap(side);
                        return sideTarget.type === "member_access_expression" &&
                            (field(sideTarget, "name")?.text ?? "") === "Month";
                    });
                    return hasOne && hasMonth;
                });
            });
            if (!found)
                return [];
            return [
                { inputClass: "month-end-overflow", construct: "new DateTime(year, month + 1, day) built by hand", assumption: "Assumes every month has a day matching the current day of the month, so moving one month forward always lands on a valid date in the next month", breakingInput: "A date on the 31st whose next month is shorter, or a date in December, which steps to a thirteenth month" },
            ];
        },
    },
    {
        // C#'s own family: the whole days of a TimeSpan read
        // through TotalDays counts 24-hour spans, not calendar
        // days, so a daylight-saving change inside the span
        // shifts the count. Reading the calendar dates' own
        // difference (a .Date subtraction's Days) is the silencing
        // shape.
        ruleId: "timespan-total-days",
        detect(ctx) {
            const found = ctx.memberAccesses.some((access) => {
                if (access.name !== "TotalDays" || access.objectNode === null)
                    return false;
                const target = unwrap(access.objectNode);
                return target.type === "binary_expression" && operatorText(target) === "-";
            });
            if (!found)
                return [];
            return [
                { inputClass: "dst-24h-assumption", construct: "the TotalDays of a span between two instants", assumption: "Assumes every calendar day is exactly 24 hours, so counting 24-hour spans counts calendar days", breakingInput: "A span crossing a daylight-saving change, whose day is 23 or 25 hours" },
            ];
        },
    },
    {
        // C#'s own family: DateTime.Month is already 1 to 12, so
        // subtracting one out of JavaScript habit (where the month
        // is 0-indexed and the adjustment runs the other way)
        // prints every month one behind.
        ruleId: "month-minus-one",
        detect(ctx) {
            const found = ctx.binaries.some((binary) => {
                if (binary.operator !== "-")
                    return false;
                if (intValue(binary.right) !== 1)
                    return false;
                const left = unwrap(binary.left);
                return left.type === "member_access_expression" &&
                    (field(left, "name")?.text ?? "") === "Month";
            });
            if (!found)
                return [];
            return [
                { inputClass: "zero-indexed-month", construct: "Month - 1 in a formatted date", assumption: "Assumes the month value a date reports is one more than the month number, so subtracting one gives the month", breakingInput: "Any date, whose formatted month comes out one less than its real month" },
            ];
        },
    },
    {
        // Contract-driven in C# (see the header): a sort or
        // reverse applied to a caller-supplied array the contract
        // promises to leave unchanged, or an element written into
        // one.
        ruleId: "mutates-input",
        detect(ctx) {
            if (!/left unchanged/.test(ctx.docLower))
                return [];
            const sortsParam = ctx.invocations.some((invocation) => {
                if (invocation.name !== "Sort" && invocation.name !== "Reverse")
                    return false;
                if (invocation.chain === null || invocation.chain.length === 0)
                    return false;
                if (invocation.chain[invocation.chain.length - 1] !== "Array")
                    return false;
                const first = invocation.args[0];
                return first !== undefined && isIdentifier(first) && ctx.paramNames.has(first.text);
            });
            const writesParam = ctx.assignments.some((assignment) => {
                const left = unwrap(assignment.left);
                if (left.type === "element_access_expression") {
                    const array = field(left, "expression");
                    return isIdentifier(array) && ctx.paramNames.has(array.text);
                }
                if (left.type === "member_access_expression") {
                    const chain = memberAccessChain(left);
                    return chain !== null && chain.length > 0 && ctx.paramNames.has(chain[0]);
                }
                return false;
            });
            if (!sortsParam && !writesParam)
                return [];
            return [
                { inputClass: "mutates-input", construct: "the caller's array sorted, reversed or written to in place", assumption: "Assumes changing the input array in place leaves the caller's array as it was, so the operation works on a copy", breakingInput: "Any array the caller still needs in its original order or contents afterwards" },
            ];
        },
    },
    {
        // C#'s own spelling of the Java TreeSet family: a
        // SortedSet sorts its values, against a contract that
        // promises first-appearance order.
        ruleId: "sortedset-ordering",
        detect(ctx) {
            if (!/first appear/.test(ctx.docLower))
                return [];
            const found = ctx.creations.some((creation) => creation.typeName === "SortedSet");
            if (!found)
                return [];
            return [
                { inputClass: "sorted-not-first-appearance", construct: "values collected into a SortedSet", assumption: "Assumes sorted order is the order values first appear in, so collecting them in a sorted set preserves their first-appearance order", breakingInput: "Values that first appear out of sorted order, such as \"banana\" before \"apple\"" },
            ];
        },
    },
    {
        // C#'s own family, the one the corpus record puts in place
        // of Java's string reference equality: casting a
        // floating-point value to an integer type truncates toward
        // zero, so a value the contract says is rounded to the
        // nearest whole number is cut instead. The cast must take
        // a plain floating-point value directly: a cast over a
        // computed expression (a TimeSpan's TotalDays read, say)
        // is a conversion of a finished result, not this shape,
        // and casting the result of a rounding call is the
        // silencing shape.
        ruleId: "truncation-cast",
        detect(ctx) {
            const found = (ctx.nodesByType.get("cast_expression") ?? []).some((cast) => {
                const castType = scalarType(typeText(field(cast, "type")));
                if (castType === null || !INT_TYPES.has(castType))
                    return false;
                const value = field(cast, "value");
                if (value === null)
                    return false;
                const target = unwrap(value);
                if (target.type !== "identifier")
                    return false;
                const valueType = scalarType(typeOf(ctx, target));
                return valueType !== null && FLOAT_TYPES.has(valueType);
            });
            if (!found)
                return [];
            return [
                { inputClass: "truncation-cast", construct: "a floating-point value cast to an integer type", assumption: "Assumes casting to an integer rounds to the nearest whole number, so the cast gives the rounded value", breakingInput: "A value with a fraction at or past the half, such as 2.7, which is cut down to 2" },
            ];
        },
    },
    {
        // The Java length-index family in C# spelling: the
        // element at index Length is one past the last element, so
        // the read always throws. The Length minus one spelling is
        // the silencing shape.
        ruleId: "length-index-off-by-one",
        detect(ctx) {
            const found = ctx.elementAccesses.some((access) => {
                const index = unwrap(access.index);
                if (index.type !== "member_access_expression")
                    return false;
                const member = field(index, "name");
                const object = field(index, "expression");
                if (member === null || member.text !== "Length")
                    return false;
                return isIdentifier(object) && isIdentifier(access.array) &&
                    object.text === access.array.text;
            });
            if (!found)
                return [];
            return [
                { inputClass: "off-by-one-index", construct: "an element read at index Length", assumption: "Assumes the last element stands at index Length, so reading there reads the last element", breakingInput: "Any array, whose read at index Length throws instead" },
            ];
        },
    },
    {
        // The Java integer-parse family in C# spelling:
        // int.Parse read into a double result cuts the fraction
        // off a value the contract spells as a decimal (it throws
        // on the fraction instead). double.Parse is the silencing
        // shape.
        ruleId: "integer-parse-for-double",
        detect(ctx) {
            const found = ctx.invocations.some((invocation) => {
                if (invocation.name !== "Parse" || invocation.chain === null)
                    return false;
                const tail = invocation.chain[invocation.chain.length - 1];
                if (tail !== "int" && tail !== "Int32")
                    return false;
                let current = invocation.node.parent;
                while (current !== null && current !== ctx.fn) {
                    if (current.type === "assignment_expression") {
                        const left = unwrap(field(current, "left") ?? current);
                        if (left.type === "element_access_expression") {
                            const array = field(left, "expression");
                            const arrayType = array !== null ? typeOf(ctx, array) : null;
                            const element = elementType(arrayType);
                            return element !== null && FLOAT_TYPES.has(element);
                        }
                        if (left.type === "identifier") {
                            const type = scalarType(ctx.types.get(left.text) ?? null);
                            return type !== null && FLOAT_TYPES.has(type);
                        }
                        return false;
                    }
                    if (current.type === "variable_declarator") {
                        const declaration = current.parent;
                        if (declaration !== null && declaration.type === "variable_declaration") {
                            const type = scalarType(typeText(field(declaration, "type")));
                            return type !== null && FLOAT_TYPES.has(type);
                        }
                        return false;
                    }
                    if (current.type === "return_statement") {
                        const type = scalarType(ctx.returnType);
                        return type !== null && FLOAT_TYPES.has(type);
                    }
                    current = current.parent;
                }
                return false;
            });
            if (!found)
                return [];
            return [
                { inputClass: "integer-parse-truncation", construct: "int.Parse(...) read as a decimal value", assumption: "Assumes a numeric string never carries a fraction, so parsing it as an integer keeps its value", breakingInput: "A string with a fraction, such as \"1.5\", which throws instead of parsing" },
            ];
        },
    },
    {
        // The whitespace family in Replace spelling:
        // Replace(" ", "") removes only the space character,
        // against a contract that promises every whitespace
        // character is removed. Contract-driven: removing spaces
        // alone is a legitimate operation when spaces are all the
        // contract names.
        ruleId: "space-only-whitespace-removal",
        detect(ctx) {
            if (!/whitespace/.test(ctx.docLower))
                return [];
            const found = ctx.invocations.some((invocation) => invocation.name === "Replace" && invocation.args.length >= 1 &&
                stringValue(invocation.args[0]) === " ");
            if (!found)
                return [];
            return [
                { inputClass: "non-space-whitespace", construct: 'Replace(" ", "") as the whitespace removal', assumption: "Assumes the space is the only whitespace character text can hold, so removing spaces removes all whitespace", breakingInput: "Text with a tab or a newline in it, which survives the removal and is counted" },
            ];
        },
    },
];
// The screen-shaped part of a turned-away result, in the same
// shape src/extractor/extract.js produces for JavaScript.
function cantTest(functionName, screen) {
    return {
        functionName: functionName ?? screen.name ?? null,
        testable: false,
        status: "can't test this yet",
        rejectionCode: screen.code ?? null,
        rejectionReason: screen.reason ?? null,
        assumptions: [],
    };
}
function runRules(ctx) {
    const entries = [];
    const seen = new Set();
    for (const rule of RULES) {
        for (const found of rule.detect(ctx)) {
            if (seen.has(found.inputClass))
                continue;
            seen.add(found.inputClass);
            entries.push({
                id: `${ctx.name}:${rule.ruleId}:${found.inputClass}`,
                function: ctx.name,
                ruleId: rule.ruleId,
                inputClass: found.inputClass,
                assumption: found.assumption,
                construct: found.construct,
                breakingInput: found.breakingInput,
                caseTemplate: {
                    id: `${ctx.name}:${rule.ruleId}:${found.inputClass}`,
                    assumption: found.assumption,
                },
            });
        }
    }
    return entries;
}
// Extract the assumptions of one C# method. The source shape
// matches the C# screen's: one method declaration, with its
// XML doc comment when the caller carries it.
export function extractCSharpAssumptions(source) {
    const screen = checkCSharpPurity(source);
    if (!screen.ok)
        return cantTest(null, screen);
    // Parse-error policy, shared with JavaScript, Python and
    // Java: a method whose parse subtree contains an ERROR node
    // is turned away, never extracted from.
    if (functionParseErrorCSharp(source) !== null) {
        return cantTest(screen.name, { code: "parse-error", reason: PARSE_ERROR_REASON });
    }
    const tree = parseCSharpMethod(source);
    const fn = firstFunctionNodeCSharp(tree.rootNode);
    if (fn === null) {
        return cantTest(screen.name, {
            code: "unsupported-shape",
            reason: "BlindMerge could not lift this function out to test it on its own yet.",
        });
    }
    const ctx = collectContext(screen.name, fn, docTextOf(fn));
    return {
        functionName: ctx.name,
        testable: true,
        status: "assumptions listed",
        rejectionCode: null,
        rejectionReason: null,
        assumptions: runRules(ctx),
    };
}
// Extract every method in a compilation unit's source, in
// source order. Each method is extracted from its own source
// slice, XML doc comment included, so a file is read method by
// method exactly as a caller handing over one method at a time
// would be. Constructors are not methods and are never
// entries, as in discovery.
export function extractAllCSharp(source) {
    if (typeof source !== "string" || source.trim() === "")
        return [];
    const tree = parseCSharp(source);
    const methods = [];
    walkCSharp(tree.rootNode, (node) => {
        if (node.type === "method_declaration")
            methods.push(node);
    });
    const results = [];
    for (const method of methods) {
        const comments = docCommentNodes(method);
        const start = comments.length > 0 ? comments[0].startIndex : method.startIndex;
        results.push(extractCSharpAssumptions(source.slice(start, method.endIndex)));
    }
    return results;
}
