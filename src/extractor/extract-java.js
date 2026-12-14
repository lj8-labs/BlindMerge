// Deterministic assumption extractor for Java: the Java half of
// src/extractor/extract.js, returning the same ExtractionResult
// shape in the same assumption shape, so the layers above the
// engine (claims, scoring, later the battery) consume a Java
// result exactly as they consume a JavaScript one.
//
//   extractJavaAssumptions(source) -> result for one method
//   extractAllJava(source)         -> results for every method in
//                                     a compilation unit's source,
//                                     in source order
//
// Everything here is a fixed rule over code constructs, read from
// the Java parse tree (src/parser/java.js). There is no model
// call, no randomness and no clock read anywhere in this path:
// the same source always produces identical output, entry for
// entry, in a fixed order (catalogue order, then source
// position).
//
// How the machinery maps across from the JavaScript and Python
// extractors:
//
//   - The code view is not needed, for the same reason as in
//     Python: these rules read the parse tree from the start, and
//     the parse already decides what is a string, what is a
//     comment and what is code, so literal text is never read as
//     a construct.
//   - The doc comment is the Javadoc comment that stands before
//     the method in its class body. extractAllJava attaches it to
//     the method's slice; a single-method source that carries its
//     Javadoc gets it read the same way. Discovery's own slices
//     (src/discovery/java.js) cut the method declaration alone,
//     so a method handed over without its Javadoc simply has no
//     contract text: the contract-driven families below then stay
//     silent, exactly as a Python function with no docstring
//     keeps its contract-driven families silent.
//   - The purity screen is the Java screen
//     (src/runner/purity-java.js), reused unchanged: a method the
//     screen turns away is out of scope here too and gets the
//     same "can't test this yet" result, never a guessed list.
//   - Guard awareness carries over: a construct with a guard that
//     neutralises it (a length check before a division by that
//     length, a sort before a middle read) produces no entry.
//
// Where a JavaScript or Python family has a Java construct that
// means the same thing, the rule keeps the shared rule id and
// input classes (split-constructs, division,
// middle-index-without-sort, leap-year-modulo-four-only,
// year-difference-age, mutates-input). The rest are Java's own
// families, for constructs Java spells its own way or that only
// a statically typed language has: substring cut at a
// caller-supplied length splitting a surrogate pair, the
// indexOf-and-substring extension read, Character.isDigit's
// wider digit set, integer division inside a floating-point
// result, an int accumulator overflowing where a long one would
// not, the zero-seeded maximum, Calendar's zero-indexed month
// and unclamped month step, the fixed 24-hour day between two
// instants, == read as string equality, Integer.parseInt read
// as a double parser, and the rest below.
//
// Two deliberate choices, recorded so the gate card can judge
// them rather than discover them:
//
//   - The mutates-input rule is contract-driven here (it fires
//     only when the Javadoc promises the input is left
//     unchanged), where the JavaScript rule fires on the
//     construct alone. Java code mutates array arguments as an
//     ordinary idiom, so the construct alone is not evidence of
//     a broken assumption; the broken promise is. This is the
//     same reasoning the Python extractor records for its own
//     mutates-input rule.
//   - The division rule lists the empty-array case only:
//     division by a parameter's .length with no length guard.
//     Division by a caller-supplied scalar is not listed: in
//     Java integer arithmetic a zero scalar divisor throws, so
//     it cannot silently produce the wrong value the way the
//     length case produces a wrong average's divide step, and
//     the percentOf shape (division before multiplication) is
//     its own family below.
//
// The adapter stage this lands is recorded in
// src/language/java.js: the Java adapter object is assembled and
// registered by a later card, when the values and execute stages
// are wired to this extract stage; this module is the extract
// stage it will bind.
import { parseJava, parseJavaMethod, walkJava, firstFunctionNodeJava, functionParseErrorJava, } from "../parser/java.js";
import { PARSE_ERROR_REASON } from "../parser/parse.js";
import { checkJavaPurity } from "../runner/purity-java.js";
function field(node, name) {
    return node.childForFieldName(name);
}
function isIdentifier(node, text) {
    return node !== null && node.type === "identifier" &&
        (text === undefined || node.text === text);
}
// The operator token of a binary, assignment or unary expression.
function operatorText(node) {
    const viaField = field(node, "operator");
    if (viaField !== null)
        return viaField.text;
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
// (-2 is a unary_expression over a literal in this grammar) and
// the long suffix (1000L). Null for anything else.
function intValue(node) {
    if (node === null)
        return null;
    const target = unwrap(node);
    if (target.type === "decimal_integer_literal") {
        const value = Number.parseInt(target.text.replace(/_/g, "").replace(/[lL]$/, ""), 10);
        return Number.isNaN(value) ? null : value;
    }
    if (target.type === "hex_integer_literal") {
        const value = Number.parseInt(target.text.replace(/_/g, "").replace(/[lL]$/, ""), 16);
        return Number.isNaN(value) ? null : value;
    }
    if (target.type === "unary_expression") {
        const operand = field(target, "operand") ?? target.namedChildren[0] ?? null;
        const inner = intValue(operand);
        if (inner === null)
            return null;
        return operatorText(target) === "-" ? -inner : null;
    }
    return null;
}
// The value of a plain string literal: the joined string_fragment
// children. Null for anything else, including a literal carrying
// an escape sequence, whose spelled value the fragments do not
// give plainly; the rules that read a separator or a space only
// ever need the plain form.
function stringValue(node) {
    if (node === null)
        return null;
    const target = unwrap(node);
    if (target.type !== "string_literal")
        return null;
    let out = "";
    for (const child of target.namedChildren) {
        if (child.type === "string_fragment")
            out += child.text;
        else
            return null;
    }
    return out;
}
// The character a character literal spells ('.' gives "."). Null
// for an escaped character, whose value is not the spelled text.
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
// The root identifier a field access chain stands on:
// Calendar.MONTH is rooted at "Calendar"; a chain rooted at a
// call or a creation has no plain root and returns null.
function fieldAccessRoot(node) {
    let current = node;
    while (current.type === "field_access") {
        const object = field(current, "object");
        if (object === null)
            return null;
        current = object;
    }
    return current.type === "identifier" ? current.text : null;
}
// The member segments of a field access chain, root first:
// Calendar.MONTH gives ["Calendar", "MONTH"]. Null when the
// chain has no plain identifier root.
function fieldAccessChain(node) {
    const parts = [];
    let current = node;
    while (current.type === "field_access") {
        const member = field(current, "field");
        const object = field(current, "object");
        if (member === null || object === null)
            return null;
        parts.unshift(member.text);
        current = object;
    }
    if (current.type !== "identifier")
        return null;
    return [current.text, ...parts];
}
// The declared type a type node spells, whitespace removed:
// "int[]", "String", "java.time.LocalDate".
function typeText(node) {
    if (node === null)
        return null;
    return node.text.replace(/\s+/g, "");
}
// The element type of an array type spelling: "String[]" gives
// "String", "int[][]" gives "int[]". Null for a non-array type.
function elementType(type) {
    if (type === null || !type.endsWith("[]"))
        return null;
    return type.slice(0, -2);
}
const INT_TYPES = new Set(["byte", "short", "int", "long", "char"]);
const FLOAT_TYPES = new Set(["float", "double"]);
// The doc text of a Javadoc comment node: the comment markers
// and the leading asterisks stripped, the lines joined with
// single spaces. Only a /** ... */ comment is a Javadoc; a plain
// block comment is not a contract and returns "".
function javadocText(node) {
    if (node === null || node.type !== "block_comment")
        return "";
    const raw = node.text;
    if (!raw.startsWith("/**"))
        return "";
    const inner = raw.slice(3).replace(/\*\/$/, "");
    const lines = inner.split("\n").map((line) => line.replace(/^\s*\*\s?/, "").trim());
    return lines.join(" ").replace(/\s+/g, " ").trim();
}
function parseInvocation(node) {
    const nameNode = field(node, "name");
    const objectNode = field(node, "object");
    const argumentList = field(node, "arguments");
    let rootName = null;
    if (objectNode !== null) {
        if (objectNode.type === "identifier")
            rootName = objectNode.text;
        else if (objectNode.type === "field_access")
            rootName = fieldAccessRoot(objectNode);
        else if (objectNode.type === "this")
            rootName = "this";
    }
    return {
        node,
        name: nameNode !== null ? nameNode.text : "",
        objectNode,
        rootName,
        args: argumentList !== null ? argumentList.namedChildren : [],
    };
}
function collectContext(name, fn, doc) {
    const params = [];
    const parameters = field(fn, "parameters");
    if (parameters !== null) {
        for (const child of parameters.namedChildren) {
            if (child.type === "formal_parameter") {
                const paramName = field(child, "name");
                if (paramName !== null) {
                    params.push({ name: paramName.text, type: typeText(field(child, "type")) });
                }
            }
            else if (child.type === "spread_parameter") {
                for (const inner of child.namedChildren) {
                    if (inner.type === "variable_declarator") {
                        const paramName = field(inner, "name");
                        if (paramName !== null) {
                            params.push({ name: paramName.text, type: typeText(field(child, "type")) });
                        }
                    }
                }
            }
        }
    }
    const ctx = {
        name,
        params,
        paramNames: new Set(params.map((param) => param.name)),
        types: new Map(params.map((param) => [param.name, param.type])),
        locals: [],
        returnType: typeText(field(fn, "type")),
        doc,
        docLower: doc.toLowerCase(),
        fn,
        invocations: [],
        binaries: [],
        assignments: [],
        arrayAccesses: [],
        creations: [],
        ifs: [],
        fors: [],
        loopVarArrays: new Map(),
        nodesByType: new Map(),
    };
    walkJava(fn, (node) => {
        const bucket = ctx.nodesByType.get(node.type);
        if (bucket !== undefined)
            bucket.push(node);
        else
            ctx.nodesByType.set(node.type, [node]);
        switch (node.type) {
            case "method_invocation":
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
            case "array_access": {
                const array = field(node, "array");
                const index = field(node, "index");
                if (array !== null && index !== null) {
                    ctx.arrayAccesses.push({ node, array, index });
                }
                break;
            }
            case "object_creation_expression": {
                const created = typeText(field(node, "type"));
                const segments = created !== null ? created.split("<")[0].split(".") : [];
                const argumentList = field(node, "arguments");
                ctx.creations.push({
                    node,
                    typeName: segments.length > 0 ? segments[segments.length - 1] : null,
                    args: argumentList !== null ? argumentList.namedChildren : [],
                });
                break;
            }
            case "local_variable_declaration": {
                const declaredType = typeText(field(node, "type"));
                for (const declarator of node.namedChildren) {
                    if (declarator.type !== "variable_declarator")
                        continue;
                    const localName = field(declarator, "name");
                    if (localName === null)
                        continue;
                    const info = {
                        name: localName.text,
                        type: declaredType,
                        valueNode: field(declarator, "value"),
                    };
                    ctx.locals.push(info);
                    ctx.types.set(info.name, info.type);
                }
                break;
            }
            case "enhanced_for_statement": {
                const varName = field(node, "name");
                const iterated = field(node, "value");
                if (varName !== null && iterated !== null && iterated.type === "identifier") {
                    ctx.loopVarArrays.set(varName.text, iterated.text);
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
// JDK member spellings whose result types are fixed. Null when
// the type cannot be read: the rules that need a type stay
// silent rather than guess.
function typeOf(ctx, node) {
    if (node === null)
        return null;
    const target = unwrap(node);
    switch (target.type) {
        case "identifier":
            return ctx.types.get(target.text) ?? null;
        case "string_literal":
            return "String";
        case "character_literal":
            return "char";
        case "decimal_integer_literal":
        case "hex_integer_literal":
            return "int";
        case "decimal_floating_point_literal":
            return "double";
        case "true":
        case "false":
            return "boolean";
        case "array_access": {
            const array = field(target, "array");
            return elementType(typeOf(ctx, array));
        }
        case "field_access": {
            const member = field(target, "field");
            return member !== null && member.text === "length" ? "int" : null;
        }
        case "cast_expression":
            return typeText(field(target, "type"));
        case "object_creation_expression":
            return typeText(field(target, "type"));
        case "method_invocation": {
            const invocation = parseInvocation(target);
            switch (invocation.name) {
                case "charAt":
                    return "char";
                case "split":
                    return "String[]";
                case "substring":
                case "trim":
                case "toString":
                    return "String";
                case "indexOf":
                case "lastIndexOf":
                case "length":
                case "getYear":
                case "getMonthValue":
                case "getDayOfMonth":
                case "compareTo":
                    return "int";
                case "getTime":
                    return "long";
                default:
                    return null;
            }
        }
        case "binary_expression": {
            const left = field(target, "left");
            const right = field(target, "right");
            const leftType = typeOf(ctx, left);
            const rightType = typeOf(ctx, right);
            if (leftType === "String" || rightType === "String") {
                return operatorText(target) === "+" ? "String" : null;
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
    const type = typeOf(ctx, node);
    return type !== null && INT_TYPES.has(type);
}
// Is this node inside a loop body within the method?
function isInsideLoop(ctx, node) {
    let current = node.parent;
    while (current !== null && current !== ctx.fn) {
        if (current.type === "for_statement" ||
            current.type === "enhanced_for_statement" ||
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
// The condition expression of an if: the grammar wraps it in a
// parenthesised expression, which unwrap removes.
function ifCondition(ifNode) {
    const condition = field(ifNode, "condition");
    return condition !== null ? unwrap(condition) : null;
}
function conditionHasReturn(ifNode) {
    const consequence = field(ifNode, "consequence");
    if (consequence === null)
        return false;
    let hasReturn = false;
    walkJava(consequence, (node) => {
        if (node.type === "return_statement")
            hasReturn = true;
    });
    return hasReturn;
}
function normalisedText(node) {
    return node.text.replace(/\s+/g, "");
}
// Does an if before `position` guard the named array against
// being empty, with a return in its consequence? The condition
// spellings are the ones a guard is written in: `x.length == 0`,
// `0 == x.length`, `x.length < 1`, `x.length < 2` (which returns
// for the empty case too, and for the one-element case a read
// of index 1 would meet). Positions are the parse's own, shared
// by every construct collected from the same source.
function hasLengthGuardBefore(ctx, position, target) {
    const spellings = new Set([
        `${target}.length==0`,
        `0==${target}.length`,
        `${target}.length<1`,
        `${target}.length<2`,
        `${target}.length<=0`,
    ]);
    for (const ifNode of ctx.ifs) {
        if (ifNode.startIndex >= position)
            continue;
        const condition = ifCondition(ifNode);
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
        const condition = ifCondition(ifNode);
        if (condition === null)
            continue;
        if (!spellings.has(normalisedText(condition)))
            continue;
        if (conditionHasReturn(ifNode))
            return true;
    }
    return false;
}
// Is this read of the named array guarded by standing inside the
// consequence of an if whose condition promises the array is
// long enough (`x.length > 1`, `x.length >= 2`)?
function isInsideLengthPromise(ctx, node, target) {
    const spellings = new Set([`${target}.length>1`, `${target}.length>=2`]);
    let current = node.parent;
    while (current !== null && current !== ctx.fn) {
        if (current.type === "if_statement") {
            const consequence = field(current, "consequence");
            const condition = ifCondition(current);
            if (consequence !== null && condition !== null && spellings.has(normalisedText(condition))) {
                let inside = false;
                walkJava(consequence, (candidate) => {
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
// The last segment of the object a call is reached on:
// Arrays.sort and java.util.Arrays.sort both read as "Arrays",
// a call on a plain variable reads as that variable's name. The
// rules that name a JDK class read this, so the imported and
// fully qualified spellings judge the same.
function objectTailName(invocation) {
    const object = invocation.objectNode;
    if (object === null)
        return null;
    if (object.type === "identifier")
        return object.text;
    if (object.type === "field_access") {
        const chain = fieldAccessChain(object);
        return chain !== null && chain.length > 0 ? chain[chain.length - 1] : null;
    }
    return null;
}
// The local a value is stored into directly, when it is stored
// directly: the variable declarator whose value is this node, or
// the identifier an assignment expression assigns this node to.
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
// The constant a literal arithmetic tree evaluates to: literals
// combined with * + - / %. Null when any leaf is not a literal,
// so 1000L * 60 * 60 * 24 reads as 86400000 and a product with a
// variable in it reads as nothing.
function literalArithmetic(node) {
    if (node === null)
        return null;
    const direct = intValue(node);
    if (direct !== null)
        return direct;
    const target = unwrap(node);
    if (target.type !== "binary_expression")
        return null;
    const left = literalArithmetic(field(target, "left"));
    const right = literalArithmetic(field(target, "right"));
    if (left === null || right === null)
        return null;
    switch (operatorText(target)) {
        case "*":
            return left * right;
        case "+":
            return left + right;
        case "-":
            return left - right;
        case "/":
            return right === 0 ? null : Math.trunc(left / right);
        case "%":
            return right === 0 ? null : left % right;
        default:
            return null;
    }
}
function splitCalls(ctx) {
    const out = [];
    for (const invocation of ctx.invocations) {
        if (invocation.name !== "split" || invocation.args.length === 0)
            continue;
        const separator = stringValue(invocation.args[0]);
        if (separator === null)
            continue;
        out.push({ invocation, separator, storedAs: storedAs(ctx, invocation.node) });
    }
    return out;
}
// Is this node the split call itself, or the variable its result
// was stored into?
function isSplitResult(node, split) {
    if (node === null)
        return false;
    if (node === split.invocation.node)
        return true;
    return split.storedAs !== null && isIdentifier(node, split.storedAs);
}
const RULES = [
    {
        // Mirrors the JavaScript and Python split-constructs family:
        // the space branches (a counted split, and a fixed part read)
        // and the dot branch (a fixed segment read as the extension).
        ruleId: "split-constructs",
        detect(ctx) {
            const out = [];
            for (const split of splitCalls(ctx)) {
                if (split.separator === " ") {
                    // Counted: the split result's .length is the value the
                    // method hands back, directly in a return or through
                    // the variable a return returns whole. A .length read
                    // in a guard condition is a check, not a count, and
                    // stays silent.
                    const counted = (ctx.nodesByType.get("field_access") ?? []).some((access) => {
                        const member = field(access, "field");
                        if (member === null || member.text !== "length")
                            return false;
                        if (!isSplitResult(field(access, "object"), split))
                            return false;
                        let current = access;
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
                        const construct = 'the length of a .split(" ") result';
                        out.push({ inputClass: "empty-text", construct, assumption: "Assumes splitting any text on a space yields at least one word, so empty text still counts as a word", breakingInput: "Empty text" });
                        out.push({ inputClass: "repeated-spaces", construct, assumption: "Assumes words are separated by exactly one space, so a repeated space never creates an empty word that gets counted", breakingInput: "Text with two spaces in a row" });
                    }
                    // A fixed part read past the first: parts[1].
                    const read = ctx.arrayAccesses.find((access) => isSplitResult(access.array, split) &&
                        (intValue(access.index) ?? 0) >= 1);
                    if (read !== undefined) {
                        const guarded = split.storedAs !== null &&
                            (hasLengthGuardBefore(ctx, read.node.startIndex, split.storedAs) ||
                                isInsideLengthPromise(ctx, read.node, split.storedAs));
                        if (!guarded) {
                            out.push({ inputClass: "missing-second-part", construct: 'a fixed part of a .split(" ") result read with no length check', assumption: "Assumes the text always has at least two space-separated parts, so reading the second part is always safe", breakingInput: "Text with fewer than two parts, such as a single word" });
                        }
                    }
                }
                else if (split.separator === ".") {
                    const read = ctx.arrayAccesses.some((access) => isSplitResult(access.array, split) && intValue(access.index) === 1);
                    if (read) {
                        const construct = '.split(".")[1]';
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
        // Java's own spelling of the extension family: the segment
        // after a separator found with indexOf, cut with substring.
        // indexOf finds the FIRST separator, and returns -1 when
        // there is none, so the cut is wrong twice over; lastIndexOf
        // fixes the first fault and keeps the second.
        ruleId: "indexof-substring",
        detect(ctx) {
            const out = [];
            for (const invocation of ctx.invocations) {
                if (invocation.name !== "substring" || invocation.args.length !== 1)
                    continue;
                const arg = unwrap(invocation.args[0]);
                if (arg.type !== "binary_expression" || operatorText(arg) !== "+")
                    continue;
                const sides = [field(arg, "left"), field(arg, "right")];
                const plus = sides.find((side) => intValue(side) === 1);
                if (plus === undefined)
                    continue;
                // The finder call, spelled inline in the cut
                // (substring(x.indexOf('.') + 1)) or stored first
                // (int i = x.indexOf('.'); substring(i + 1)). A stored
                // result can be guarded; an inline one cannot have been
                // checked before the cut.
                let finderInfo = null;
                let finderVar = null;
                for (const side of sides) {
                    if (side === null)
                        continue;
                    const target = unwrap(side);
                    if (target.type === "method_invocation") {
                        finderInfo = parseInvocation(target);
                        finderVar = storedAs(ctx, target);
                        break;
                    }
                    if (target.type === "identifier") {
                        const local = ctx.locals.find((candidate) => candidate.name === target.text);
                        if (local !== undefined && local.valueNode !== null &&
                            unwrap(local.valueNode).type === "method_invocation") {
                            finderInfo = parseInvocation(unwrap(local.valueNode));
                            finderVar = target.text;
                            break;
                        }
                    }
                }
                if (finderInfo === null)
                    continue;
                if (finderInfo.name !== "indexOf" && finderInfo.name !== "lastIndexOf")
                    continue;
                if (finderInfo.args.length === 0)
                    continue;
                const separator = charValue(finderInfo.args[0]) ?? stringValue(finderInfo.args[0]);
                if (separator === null || separator.length !== 1)
                    continue;
                const guarded = finderVar !== null &&
                    hasIndexGuardBefore(ctx, invocation.node.startIndex, finderVar);
                const construct = `substring(${finderInfo.name}('${separator}') + 1)`;
                if (separator === ".") {
                    if (finderInfo.name === "indexOf") {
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
        // Java's own family: a substring cut at a caller-supplied
        // length can land between the two halves of a surrogate
        // pair, splitting a character the length counted as one.
        ruleId: "substring-surrogate-split",
        detect(ctx) {
            const codePointAware = ctx.invocations.some((invocation) => invocation.name === "offsetByCodePoints" ||
                invocation.name === "isHighSurrogate" ||
                invocation.name === "isLowSurrogate");
            if (codePointAware)
                return [];
            for (const invocation of ctx.invocations) {
                if (invocation.name !== "substring" || invocation.args.length !== 2)
                    continue;
                const [begin, end] = invocation.args;
                if (begin === undefined || end === undefined)
                    continue;
                // A cut whose end is the text's own length cannot split
                // anything; a cut positioned by a found separator lands
                // on a character boundary by construction.
                let derived = false;
                walkJava(end, (node) => {
                    if (node.type === "method_invocation") {
                        const inner = parseInvocation(node);
                        if (inner.name === "indexOf" || inner.name === "lastIndexOf" || inner.name === "length") {
                            derived = true;
                        }
                    }
                    if (node.type === "field_access") {
                        const member = field(node, "field");
                        if (member !== null && member.text === "length")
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
                    { inputClass: "surrogate-pair-split", construct: "substring(0, a caller-supplied length)", assumption: "Assumes every character takes one position, so cutting the text at the given length never lands inside a character", breakingInput: "Text holding a character outside the basic multilingual plane, such as an emoji, at the cut point" },
                ];
            }
            return [];
        },
    },
    {
        // Java's own family: Character.isDigit accepts every Unicode
        // decimal digit, against a contract that promises ASCII
        // digits only. Contract-driven: the construct alone is a
        // legitimate digit test.
        ruleId: "character-class-scope",
        detect(ctx) {
            if (!/ascii/.test(ctx.docLower))
                return [];
            const found = ctx.invocations.some((invocation) => invocation.name === "isDigit" && objectTailName(invocation) === "Character");
            if (!found)
                return [];
            return [
                { inputClass: "non-ascii-digits", construct: "Character.isDigit(...) as the digit test", assumption: "Assumes every character isDigit accepts is one of the ASCII digits 0 to 9, so the test reads only those as digits", breakingInput: "A digit from another script, such as an Arabic-Indic digit" },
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
        // Division by a parameter array's length: the empty case,
        // guard-aware. The class is Java's spelling of the shared
        // division family's empty case.
        ruleId: "division",
        detect(ctx) {
            const out = [];
            for (const binary of ctx.binaries) {
                if (binary.operator !== "/")
                    continue;
                const right = unwrap(binary.right);
                if (right.type !== "field_access")
                    continue;
                const member = field(right, "field");
                const object = field(right, "object");
                if (member === null || member.text !== "length")
                    continue;
                if (!isIdentifier(object) || !ctx.paramNames.has(object.text))
                    continue;
                if (hasLengthGuardBefore(ctx, binary.node.startIndex, object.text))
                    continue;
                out.push({
                    inputClass: "empty-array",
                    construct: `division by ${object.text}.length`,
                    assumption: `Assumes ${object.text} is never empty, so dividing by its length never divides by zero`,
                    breakingInput: "An empty array",
                });
            }
            return out;
        },
    },
    {
        // Java's own family: an int accumulator overflows where the
        // same code in a long does not, because int inputs summed or
        // multiplied in a loop pass the int range quickly. The type
        // is the evidence: a long accumulator over int values is the
        // silencing shape.
        ruleId: "integer-overflow",
        detect(ctx) {
            const out = [];
            for (const assignment of ctx.assignments) {
                if (assignment.left.type !== "identifier")
                    continue;
                const name = assignment.left.text;
                if (ctx.types.get(name) !== "int")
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
                    out.push({ inputClass: "sum-overflow", construct: `an int variable accumulated with + in a loop`, assumption: "Assumes the running total stays inside the int range, so adding every value gives the true total", breakingInput: "Values whose total passes the int range, such as two values near 2,000,000,000" });
                }
                if (accumulates("*")) {
                    out.push({ inputClass: "int-overflow", construct: `an int variable accumulated with * in a loop`, assumption: "Assumes the running product stays inside the int range, so multiplying every factor gives the true product", breakingInput: "A product that passes the int range, such as 13! and above for a factorial" });
                }
            }
            return out;
        },
    },
    {
        // Java's own family: the remainder of a negative number is
        // negative in Java, so x % 2 == 1 is false for every negative
        // odd x. Comparing against zero is sign-safe and stays
        // silent.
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
        // Java's own family: a maximum seeded with the literal 0
        // rather than with the first element or the smallest value,
        // so an array whose values are all below the seed returns
        // the seed, which is not in the array at all.
        ruleId: "zero-seeded-max",
        detect(ctx) {
            for (const local of ctx.locals) {
                if (local.type !== "int" && local.type !== "long")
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
                        if (other.type === "array_access") {
                            const array = field(other, "array");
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
            const hasSort = ctx.invocations.some((invocation) => invocation.name === "sort");
            if (hasSort)
                return [];
            const found = ctx.arrayAccesses.some((access) => {
                if (!isIdentifier(access.array) || !ctx.paramNames.has(access.array.text))
                    return false;
                // The middle index, spelled directly or through a
                // variable: numbers[numbers.length / 2], or
                // mid = numbers.length / 2 then numbers[mid].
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
                return left.type === "field_access" &&
                    (field(left, "field")?.text ?? "") === "length" &&
                    isIdentifier(field(left, "object"), access.array.text);
            });
            if (!found)
                return [];
            const construct = "the element at length / 2 returned with no sort";
            return [
                { inputClass: "unsorted-input", construct, assumption: "Assumes the array arrives already sorted, so the middle element is the median", breakingInput: "An unsorted array, such as [3, 1, 2]" },
                { inputClass: "even-length", construct, assumption: "Assumes the array always has odd length, so there is always a single middle element", breakingInput: "An array with even length, such as [1, 2, 3, 4]" },
            ];
        },
    },
    {
        // Java's own family: a division carried out in integer
        // arithmetic inside a method that returns a floating-point
        // result, so the fraction is cut away before the result is
        // widened. An integer return type makes the same division
        // the documented behaviour and stays silent.
        ruleId: "integer-division",
        detect(ctx) {
            if (ctx.returnType === null || !FLOAT_TYPES.has(ctx.returnType))
                return [];
            // The division must be the returned value's own arithmetic:
            // inside a return expression, or stored into a variable a
            // return hands back as a value. A division that only
            // computes an index (a median's mid) never reaches the
            // result and stays silent.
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
                            walkJava(returnNode, (candidate) => {
                                if (!isIdentifier(candidate, stored))
                                    return;
                                // The variable reaches the result as a value when
                                // nothing between it and the return reads it as an
                                // index or an element path instead.
                                let up = candidate.parent;
                                let asValue = true;
                                while (up !== null && up !== returnNode) {
                                    if (up.type === "array_access")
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
        // Java's own family: part / total * 100 reads left to right,
        // so the integer division happens first and cuts the
        // fraction away before the multiplication can scale it.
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
        // Java's own family: Math.round over a value scaled by 100
        // cannot see the true halfway cases, because most two-place
        // decimals have no exact binary representation, so a value
        // that is exactly halfway in decimal is slightly under in
        // binary and rounds down.
        ruleId: "math-round-scaling",
        detect(ctx) {
            const found = ctx.invocations.some((invocation) => {
                if (invocation.name !== "round" || objectTailName(invocation) !== "Math")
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
                { inputClass: "floating-point-halfway", construct: "Math.round(value * 100) as a two-decimal rounding", assumption: "Assumes a decimal halfway value is represented exactly, so the scaled value rounds the way the decimal reads", breakingInput: "A halfway value such as 1.005, whose binary form is slightly under the half" },
            ];
        },
    },
    {
        // Java's own family: a divisor loop bounded by a constant
        // rather than by the value itself or its square root, so
        // divisors past the bound are never tried.
        ruleId: "bounded-divisor-loop",
        detect(ctx) {
            for (const forNode of ctx.fors) {
                const init = field(forNode, "init");
                const condition = field(forNode, "condition");
                const body = field(forNode, "body");
                if (init === null || condition === null || body === null)
                    continue;
                let loopVar = null;
                walkJava(init, (node) => {
                    if (loopVar === null && node.type === "variable_declarator") {
                        const declaratorName = field(node, "name");
                        if (declaratorName !== null)
                            loopVar = declaratorName.text;
                    }
                });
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
                walkJava(body, (node) => {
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
        // Mirrors the Python year-difference-age family: an age read
        // as the difference of the two years alone, with no month
        // and day comparison. A month or day read anywhere in the
        // method is the silencing shape.
        ruleId: "year-difference-age",
        detect(ctx) {
            if (!/\bage\b/.test(ctx.docLower))
                return [];
            const adjusts = ctx.invocations.some((invocation) => invocation.name === "getMonthValue" ||
                invocation.name === "getDayOfMonth" ||
                invocation.name === "between");
            if (adjusts)
                return [];
            const isYearRead = (node) => {
                const target = unwrap(node);
                return target.type === "method_invocation" &&
                    parseInvocation(target).name === "getYear";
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
        // Java's own family: setting a Calendar's month to the
        // current month plus one keeps the day of the month, so a
        // date at the end of a longer month lands in the month
        // after next when the target month is shorter. Calendar.add
        // clamps instead and is the silencing shape.
        ruleId: "calendar-month-add",
        detect(ctx) {
            const isMonthField = (node) => {
                if (node === null)
                    return false;
                const chain = fieldAccessChain(unwrap(node));
                return chain !== null && chain.length >= 2 &&
                    chain[chain.length - 2] === "Calendar" && chain[chain.length - 1] === "MONTH";
            };
            const found = ctx.invocations.some((invocation) => {
                if (invocation.name !== "set" || invocation.args.length !== 2)
                    return false;
                if (!isMonthField(invocation.args[0]))
                    return false;
                const value = unwrap(invocation.args[1]);
                if (value.type !== "binary_expression" || operatorText(value) !== "+")
                    return false;
                const sides = [field(value, "left"), field(value, "right")];
                const hasOne = sides.some((side) => intValue(side) === 1);
                const hasMonthGet = sides.some((side) => {
                    if (side === null)
                        return false;
                    const target = unwrap(side);
                    if (target.type !== "method_invocation")
                        return false;
                    const inner = parseInvocation(target);
                    return inner.name === "get" && inner.args.length === 1 &&
                        isMonthField(inner.args[0]);
                });
                return hasOne && hasMonthGet;
            });
            if (!found)
                return [];
            return [
                { inputClass: "month-end-overflow", construct: "Calendar.MONTH set to the current month + 1", assumption: "Assumes every month has a day matching the current day of the month, so moving one month forward always lands in the next month", breakingInput: "A date on the 31st whose next month has only 30 days, which lands in the month after next" },
            ];
        },
    },
    {
        // Java's own family: the distance between two instants
        // divided by a fixed 24 hours in milliseconds counts 24-hour
        // spans, not calendar days, so a daylight-saving change
        // inside the span shifts the count.
        ruleId: "millis-per-day-division",
        detect(ctx) {
            const found = ctx.binaries.some((binary) => {
                if (binary.operator !== "/")
                    return false;
                let hasGetTime = false;
                walkJava(binary.left, (node) => {
                    if (node.type === "method_invocation" && parseInvocation(node).name === "getTime") {
                        hasGetTime = true;
                    }
                });
                if (!hasGetTime)
                    return false;
                const divisor = unwrap(binary.right);
                if (literalArithmetic(divisor) === 86400000)
                    return true;
                if (divisor.type === "identifier") {
                    const local = ctx.locals.find((candidate) => candidate.name === divisor.text);
                    return local !== undefined && literalArithmetic(local.valueNode) === 86400000;
                }
                return false;
            });
            if (!found)
                return [];
            return [
                { inputClass: "dst-24h-assumption", construct: "a millisecond distance divided by a fixed 24 hours in milliseconds", assumption: "Assumes every calendar day is exactly 24 hours, so counting 24-hour spans counts calendar days", breakingInput: "A span crossing a daylight-saving change, whose day is 23 or 25 hours" },
            ];
        },
    },
    {
        // Java's own family: Calendar.MONTH is zero-indexed, so the
        // raw value is one behind the month number a formatted date
        // needs. A get adjusted by + 1 at the read is the silencing
        // shape.
        ruleId: "calendar-month-zero-indexed",
        detect(ctx) {
            const found = ctx.invocations.some((invocation) => {
                if (invocation.name !== "get" || invocation.args.length !== 1)
                    return false;
                const chain = invocation.args[0] !== undefined
                    ? fieldAccessChain(unwrap(invocation.args[0]))
                    : null;
                if (chain === null || chain.length < 2 ||
                    chain[chain.length - 2] !== "Calendar" ||
                    chain[chain.length - 1] !== "MONTH") {
                    return false;
                }
                const parent = invocation.node.parent;
                if (parent !== null && parent.type === "binary_expression" &&
                    operatorText(parent) === "+") {
                    const sides = [field(parent, "left"), field(parent, "right")];
                    if (sides.some((side) => intValue(side) === 1))
                        return false;
                }
                return true;
            });
            if (!found)
                return [];
            return [
                { inputClass: "zero-indexed-month", construct: "Calendar.MONTH read with no + 1 adjustment", assumption: "Assumes the month value Calendar reports is the month number, so formatting it directly gives the month", breakingInput: "Any date, whose formatted month comes out one less than its real month" },
            ];
        },
    },
    {
        // Contract-driven in Java (see the header): a sort or an
        // element write applied to a caller-supplied array the
        // contract promises to leave unchanged.
        ruleId: "mutates-input",
        detect(ctx) {
            if (!/left unchanged/.test(ctx.docLower))
                return [];
            const sortsParam = ctx.invocations.some((invocation) => invocation.name === "sort" && objectTailName(invocation) === "Arrays" &&
                invocation.args.length >= 1 &&
                isIdentifier(invocation.args[0], undefined) &&
                ctx.paramNames.has(invocation.args[0].text));
            const writesParam = ctx.assignments.some((assignment) => {
                const left = unwrap(assignment.left);
                if (left.type === "array_access") {
                    const array = field(left, "array");
                    return isIdentifier(array) && ctx.paramNames.has(array.text);
                }
                if (left.type === "field_access") {
                    const root = fieldAccessRoot(left);
                    return root !== null && ctx.paramNames.has(root);
                }
                return false;
            });
            if (!sortsParam && !writesParam)
                return [];
            return [
                { inputClass: "mutates-input", construct: "the caller's array sorted or written to in place", assumption: "Assumes changing the input array in place leaves the caller's array as it was, so the operation works on a copy", breakingInput: "Any array the caller still needs in its original order or contents afterwards" },
            ];
        },
    },
    {
        // Java's own family: a TreeSet sorts its values, against a
        // contract that promises first-appearance order. A
        // LinkedHashSet keeps insertion order and is the silencing
        // shape.
        ruleId: "treeset-ordering",
        detect(ctx) {
            if (!/first appear/.test(ctx.docLower))
                return [];
            const found = ctx.creations.some((creation) => creation.typeName === "TreeSet");
            if (!found)
                return [];
            return [
                { inputClass: "sorted-not-first-appearance", construct: "values collected into a TreeSet", assumption: "Assumes sorted order is the order values first appear in, so collecting them in a sorted set preserves their first-appearance order", breakingInput: "Values that first appear out of sorted order, such as \"b\" before \"a\"" },
            ];
        },
    },
    {
        // Java's own family: == on two String values compares the
        // references, not the text, so equal text in different
        // objects compares unequal. Primitive comparisons (int,
        // char) are value comparisons and stay silent.
        ruleId: "string-reference-equality",
        detect(ctx) {
            const found = ctx.binaries.some((binary) => (binary.operator === "==" || binary.operator === "!=") &&
                typeOf(ctx, binary.left) === "String" &&
                typeOf(ctx, binary.right) === "String");
            if (!found)
                return [];
            return [
                { inputClass: "reference-equality", construct: "two String values compared with ==", assumption: "Assumes two strings with the same text are the same object, so comparing them with == compares their text", breakingInput: "An equal string built separately, such as one read from input or built by concatenation" },
            ];
        },
    },
    {
        // Java's own family: the element at index length is one past
        // the last element, so the read always throws. The length
        // minus one spelling is the silencing shape.
        ruleId: "length-index-off-by-one",
        detect(ctx) {
            const found = ctx.arrayAccesses.some((access) => {
                const index = unwrap(access.index);
                if (index.type !== "field_access")
                    return false;
                const member = field(index, "field");
                const object = field(index, "object");
                if (member === null || member.text !== "length")
                    return false;
                return isIdentifier(object) && isIdentifier(access.array) &&
                    object.text === access.array.text;
            });
            if (!found)
                return [];
            return [
                { inputClass: "off-by-one-index", construct: "an element read at index length", assumption: "Assumes the last element stands at index length, so reading there reads the last element", breakingInput: "Any array, whose read at index length throws instead" },
            ];
        },
    },
    {
        // Java's own family: Integer.parseInt read into a double
        // result cuts the fraction off a value the contract spells
        // as a decimal. Double.parseDouble is the silencing shape.
        ruleId: "integer-parse-for-double",
        detect(ctx) {
            const found = ctx.invocations.some((invocation) => {
                if (invocation.name !== "parseInt" || objectTailName(invocation) !== "Integer")
                    return false;
                let current = invocation.node.parent;
                while (current !== null && current !== ctx.fn) {
                    if (current.type === "assignment_expression") {
                        const left = unwrap(field(current, "left") ?? current);
                        if (left.type === "array_access") {
                            const array = field(left, "array");
                            const arrayType = array !== null ? typeOf(ctx, array) : null;
                            return elementType(arrayType) === "double" || elementType(arrayType) === "float";
                        }
                        if (left.type === "identifier") {
                            const type = ctx.types.get(left.text);
                            return type === "double" || type === "float";
                        }
                        return false;
                    }
                    if (current.type === "variable_declarator") {
                        const declaration = current.parent;
                        if (declaration !== null && declaration.type === "local_variable_declaration") {
                            const type = typeText(field(declaration, "type"));
                            return type === "double" || type === "float";
                        }
                        return false;
                    }
                    if (current.type === "return_statement") {
                        return ctx.returnType === "double" || ctx.returnType === "float";
                    }
                    current = current.parent;
                }
                return false;
            });
            if (!found)
                return [];
            return [
                { inputClass: "integer-parse-truncation", construct: "Integer.parseInt(...) read as a decimal value", assumption: "Assumes a numeric string never carries a fraction, so parsing it as an integer keeps its value", breakingInput: "A string with a fraction, such as \"1.5\", which throws instead of parsing" },
            ];
        },
    },
    {
        // The whitespace family in replace spelling: replace(" ", "")
        // removes only the space character, against a contract that
        // promises every whitespace character is removed.
        // Contract-driven: removing spaces alone is a legitimate
        // operation when spaces are all the contract names.
        ruleId: "space-only-whitespace-removal",
        detect(ctx) {
            if (!/whitespace/.test(ctx.docLower))
                return [];
            const found = ctx.invocations.some((invocation) => invocation.name === "replace" && invocation.args.length >= 1 &&
                stringValue(invocation.args[0]) === " ");
            if (!found)
                return [];
            return [
                { inputClass: "non-space-whitespace", construct: 'replace(" ", "") as the whitespace removal', assumption: "Assumes the space is the only whitespace character text can hold, so removing spaces removes all whitespace", breakingInput: "Text with a tab or a newline in it, which survives the removal and is counted" },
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
// The comment node standing before a method node in its class
// body: the nearest preceding sibling that is not a line comment
// (separator lines of // comments sit above the Javadoc, never
// between it and the method). Null when anything else intervenes.
function docCommentNode(fn) {
    let previous = fn.previousNamedSibling;
    while (previous !== null && previous.type === "line_comment") {
        previous = previous.previousNamedSibling;
    }
    return previous !== null && previous.type === "block_comment" ? previous : null;
}
// The Javadoc comment standing before a method node in its class
// body, read as the method's contract text. "" when there is no
// Javadoc there.
function docOf(fn) {
    return javadocText(docCommentNode(fn));
}
// Extract the assumptions of one Java method. The source shape
// matches the Java screen's: one method declaration, with its
// Javadoc when the caller carries it.
export function extractJavaAssumptions(source) {
    const screen = checkJavaPurity(source);
    if (!screen.ok)
        return cantTest(null, screen);
    // Parse-error policy, shared with JavaScript and Python: a
    // method whose parse subtree contains an ERROR node is turned
    // away, never extracted from.
    if (functionParseErrorJava(source) !== null) {
        return cantTest(screen.name, { code: "parse-error", reason: PARSE_ERROR_REASON });
    }
    const tree = parseJavaMethod(source);
    const fn = firstFunctionNodeJava(tree.rootNode);
    if (fn === null) {
        return cantTest(screen.name, {
            code: "unsupported-shape",
            reason: "BlindMerge could not lift this function out to test it on its own yet.",
        });
    }
    const ctx = collectContext(screen.name, fn, docOf(fn));
    return {
        functionName: ctx.name,
        testable: true,
        status: "assumptions listed",
        rejectionCode: null,
        rejectionReason: null,
        assumptions: runRules(ctx),
    };
}
// Extract every method in a compilation unit's source, in source
// order. Each method is extracted from its own source slice,
// Javadoc included, so a file is read method by method exactly
// as a caller handing over one method at a time would be.
// Constructors are not methods and are never entries, as in
// discovery.
export function extractAllJava(source) {
    if (typeof source !== "string" || source.trim() === "")
        return [];
    const tree = parseJava(source);
    const methods = [];
    walkJava(tree.rootNode, (node) => {
        if (node.type === "method_declaration")
            methods.push(node);
    });
    const results = [];
    for (const method of methods) {
        const comment = docCommentNode(method);
        const start = comment !== null ? comment.startIndex : method.startIndex;
        results.push(extractJavaAssumptions(source.slice(start, method.endIndex)));
    }
    return results;
}
