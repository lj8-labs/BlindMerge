// Deterministic assumption extractor for the BlindMerge engine.
//
//   extractAssumptions(source) -> result for one function
//   extractAll(source)         -> results for every top-level function
//                                 declaration found in a module source,
//                                 in source order
//
// The extractor reads a pure JavaScript function and lists the hidden
// assumptions its code makes about its inputs: one entry per assumption,
// in plain language, each tied to the code construct that implies it and
// to the class of input that would break it. The input battery (the next
// engine card) consumes exactly these entries: it turns each one into
// runner cases that share the entry's id and assumption text and add
// concrete args, in the runner's case shape { id, assumption, args,
// expected? } (see src/runner/sandbox.js).
//
// Everything here is a fixed rule over code constructs. There is no
// model call, no randomness and no clock read anywhere in this path:
// the same source always produces identical output, entry for entry,
// in a fixed order (catalogue order, then source position).
//
// A rule fires on a construct, never on a function's name. Some
// families are contract-driven: they fire only when the function's
// doc comment describes the behaviour the construct falls short of
// (a numeric contract for a comparator-less sort, a stated range for
// a partial clamp, and so on). That is deliberate — the contract is
// the specification, and it is what keeps those families precise —
// but it means an undocumented function only ever gets the
// code-only rules (division, indexOf, modulo, deep reads, ...).
// Coverage descriptions must not imply construct-only coverage for
// the contract-driven families. Every rule
// is guard-aware: the same construct with a guard that neutralises it
// (a zero check before a division, optional chaining on a deep read, a
// comparator on a sort, a copy before an in-place operation, and so on)
// produces no entry. Constructs that can never run — statements after
// an unconditional return at the top level of the body, or after a pair
// of complementary guard returns — are not read at all, and neither is
// text inside string literals, template text, regex literals or
// comments: the shared tree-sitter front end (src/parser/parse.js)
// first builds a code view of the source with all
// of that blanked out (positions are preserved, so a construct found
// in the view can be quoted from the original source). Every rule
// now finds the construct it fires on in the parse tree itself, via
// the parser's tree queries (prepareSource in src/parser/parse.js):
// the calls, binary expressions, member reads, assignments and
// numbers of the live body, the statement- and pattern-shaped
// structure (loops, member chains, object literals, subscript
// reads), and the guard shapes the guard helpers read, all in
// source order and all from the one parse of the source. Each
// source is prepared once and the prepared result is passed into
// the context builder, so a module with N functions is parsed once
// for its constructs, not once per function.
//
// Scope follows the runner's purity screen (src/runner/purity.js),
// which is reused here unchanged rather than redefined: a function the
// screen turns away is out of scope for the extractor too, and gets an
// explicit "can't test this yet" result with the screen's plain-
// language reason — never a guessed list of assumptions.
import { checkPurity, analyseSource } from "../runner/purity.js";
import { prepareSource, functionParseError, PARSE_ERROR_REASON } from "../parser/parse.js";
// ---------------------------------------------------------------------------
// Code view: the shared tree-sitter view from src/parser/parse.js,
// imported below. It blanks comments, string contents, template text
// and regex pattern contents while preserving length, newlines and
// offsets, and keeps template interpolations as code. Every
// construct check runs against the view (positions are preserved, so
// a construct found in the view can be quoted from the original
// source). This module used to carry its own hand-written copy of
// that scanner; the parse now decides what is literal text.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Small structural helpers over the code view.
// ---------------------------------------------------------------------------
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
// The doc comment immediately before a position: a block comment that
// ends within a few blank lines of the start, or the run of line
// comments directly above it. Read from the original source.
function docBefore(source, start) {
    const before = source.slice(0, start);
    // The nearest block comment that ends just before the start: find
    // the last close, then the last open before it, and require only
    // whitespace between the close and the start.
    const close = before.lastIndexOf("*/");
    if (close !== -1 && before.slice(close + 2).trim() === "") {
        const open = before.lastIndexOf("/*", close);
        if (open !== -1) {
            return before.slice(open, close + 2)
                .replace(/\/\*|\*\//g, " ").replace(/^\s*\*/gm, " ");
        }
    }
    const lines = [];
    const rawLines = before.split("\n");
    for (let k = rawLines.length - 1; k >= 0; k -= 1) {
        const line = rawLines[k].trim();
        if (line.startsWith("//"))
            lines.unshift(line.replace(/^\/\/\s?/, ""));
        else if (line === "" && lines.length === 0)
            continue;
        else
            break;
    }
    return lines.join("\n");
}
// Live view of a function body: statements that can never run are
// blanked. The parser works out the body's dead-code edge from its
// top-level statements (everything after an unconditional return,
// or after two guard returns whose conditions are complements of
// each other); this applies that edge to the view, keeping the
// body's braces and every offset.
function liveBodyView(prepared, bodyStart, bodyEnd) {
    const whole = prepared.view.slice(bodyStart, bodyEnd + 1);
    const dead = prepared.constructs.deadBodies.find((body) => body.startIndex === bodyStart && body.endIndex === bodyEnd + 1);
    if (!dead || dead.deadFrom < 0)
        return whole;
    const chars = whole.split("");
    for (let k = dead.deadFrom - bodyStart; k < bodyEnd - bodyStart; k += 1) {
        if (chars[k] !== "\n" && chars[k] !== "\r")
            chars[k] = " ";
    }
    return chars.join("");
}
// Does the body's text end with an Object.keys(...) call whose
// arguments hold no nested call or grouping? Only an expression
// body can end that way (a block body ends with its closing
// brace), and the call must be the body's last construct: its
// closing parenthesis is the body's last meaningful character,
// past an optional semicolon.
function bodyEndsWithObjectKeysCall(bodyView, calls) {
    let end = bodyView.length - 1;
    while (end >= 0 && /\s/.test(bodyView[end]))
        end -= 1;
    if (end >= 0 && bodyView[end] === ";") {
        end -= 1;
        while (end >= 0 && /\s/.test(bodyView[end]))
            end -= 1;
    }
    if (end < 0 || bodyView[end] !== ")")
        return false;
    return calls.some((call) => call.calleeObject === "Object" && call.calleeName === "keys" &&
        call.endIndex === end + 1 &&
        call.argTexts.every((text) => !text.includes("(") && !text.includes(")")));
}
// Extract the pieces the rules read for one function whose
// declaration or binding starts at `start` in the original source.
// The function's shape comes from the prepared parse: the shapes
// the text checks lifted out are the ones recorded there, and the
// acceptance rules are theirs too (a generator is never lifted; an
// async declaration is not a shape they read; a scan candidate
// keyed under a function expression's `function` keyword must be
// named).
function functionContext(source, prepared, start) {
    const shape = prepared.shapes.get(start);
    if (!shape)
        return null;
    if (shape.isGenerator)
        return null;
    if (shape.kind === "declaration" && (shape.isAsync || shape.name === null))
        return null;
    if (shape.kind === "bare" && start !== shape.nodeStart && shape.name === null)
        return null;
    return finishContext(source, prepared, start, shape.name ?? "fn", shape);
}
function finishContext(source, prepared, start, name, shape) {
    const view = prepared.view;
    let bodyStart;
    let bodyEnd;
    let bodyView;
    if (!shape.expressionBody) {
        bodyStart = shape.bodyStart;
        bodyEnd = shape.bodyEnd;
        bodyView = liveBodyView(prepared, bodyStart, bodyEnd);
    }
    else {
        // Expression body: runs to the end of the supplied source.
        bodyStart = shape.bodyStart;
        bodyEnd = view.length - 1;
        bodyView = view.slice(bodyStart);
    }
    const fullView = view.slice(start, bodyEnd + 1);
    const doc = docBefore(source, start);
    // Tree queries over the whole supplied source, kept for this
    // function's body span and only where the construct is live: the
    // live body view blanks dead statements to spaces, so a construct
    // whose first character is a space there can never run and is
    // dropped, as the text checks never read it either. The queries
    // were computed once for the source (prepareSource), not once
    // per function.
    const all = prepared.constructs;
    const live = (index) => index >= bodyStart && index <= bodyEnd && bodyView[index - bodyStart] !== " ";
    const rel = (index) => index - bodyStart;
    const calls = all.calls.filter((call) => live(call.startIndex)).map((call) => ({
        ...call,
        startIndex: rel(call.startIndex),
        endIndex: rel(call.endIndex),
        calleeNameIndex: rel(call.calleeNameIndex),
        openParenIndex: rel(call.openParenIndex),
        argStartIndices: call.argStartIndices.map(rel),
        argEndIndices: call.argEndIndices.map(rel),
    }));
    return {
        name,
        params: shape.params,
        doc,
        // Whitespace-normalised: a phrase in a doc comment can wrap
        // across lines, and contract phrases must still match.
        docLower: doc.replace(/\s+/g, " ").toLowerCase(),
        // Live code view of the body (dead statements blanked).
        body: bodyView,
        // Code view of the whole function (used where reachability inside
        // the body is not the question, e.g. presence of a helper call).
        full: fullView,
        rawBody: source.slice(bodyStart, bodyEnd + 1),
        rawFull: source.slice(start, bodyEnd + 1),
        calls,
        binaries: all.binaries.filter((binary) => live(binary.startIndex)).map((binary) => ({
            ...binary,
            startIndex: rel(binary.startIndex),
            endIndex: rel(binary.endIndex),
            leftEndIndex: rel(binary.leftEndIndex),
            operatorIndex: rel(binary.operatorIndex),
        })),
        members: all.members.filter((member) => live(member.startIndex)).map((member) => ({
            ...member,
            startIndex: rel(member.startIndex),
        })),
        assignments: all.assignments.filter((assignment) => live(assignment.startIndex)).map((assignment) => ({
            ...assignment,
            startIndex: rel(assignment.startIndex),
            endIndex: rel(assignment.endIndex),
            rightStartIndex: rel(assignment.rightStartIndex),
            rightCoreStartIndex: rel(assignment.rightCoreStartIndex),
        })),
        numbers: all.numbers.filter((number) => live(number.startIndex)).map((number) => ({
            ...number,
            startIndex: rel(number.startIndex),
        })),
        subscripts: all.subscripts.filter((subscript) => live(subscript.startIndex)).map((subscript) => ({
            ...subscript,
            startIndex: rel(subscript.startIndex),
            endIndex: rel(subscript.endIndex),
        })),
        chains: all.chains.filter((chain) => live(chain.startIndex)).map((chain) => ({
            ...chain,
            startIndex: rel(chain.startIndex),
            endIndex: rel(chain.endIndex),
        })),
        loops: all.loops.filter((loop) => live(loop.startIndex)).map((loop) => ({
            ...loop,
            startIndex: rel(loop.startIndex),
        })),
        ifs: all.ifs.filter((clause) => live(clause.startIndex)).map((clause) => ({
            ...clause,
            startIndex: rel(clause.startIndex),
        })),
        objects: all.objects.filter((object) => live(object.startIndex)).map((object) => ({
            ...object,
            startIndex: rel(object.startIndex),
        })),
        identifiers: all.identifiers.filter((identifier) => live(identifier.startIndex)).map((identifier) => ({
            ...identifier,
            startIndex: rel(identifier.startIndex),
        })),
        unaries: all.unaries.filter((unary) => live(unary.startIndex)).map((unary) => ({
            ...unary,
            startIndex: rel(unary.startIndex),
            endIndex: rel(unary.endIndex),
        })),
        kwGuards: all.kwGuards.filter((guard) => live(guard.startIndex)).map((guard) => ({
            ...guard,
            startIndex: rel(guard.startIndex),
            branchStart: rel(guard.branchStart),
            branchEnd: rel(guard.branchEnd),
            elseStart: guard.elseStart === null ? null : rel(guard.elseStart),
            elseEnd: guard.elseEnd === null ? null : rel(guard.elseEnd),
        })),
        atoms: all.atoms.filter((atom) => live(atom.startIndex)).map((atom) => ({
            ...atom,
            startIndex: rel(atom.startIndex),
            endIndex: rel(atom.endIndex),
        })),
        ternaries: all.ternaries.filter((ternary) => live(ternary.startIndex)).map((ternary) => ({
            ...ternary,
            startIndex: rel(ternary.startIndex),
            condStart: rel(ternary.condStart),
            condEnd: rel(ternary.condEnd),
            questionIndex: rel(ternary.questionIndex),
            colonIndex: rel(ternary.colonIndex),
            consStart: rel(ternary.consStart),
            altStart: rel(ternary.altStart),
            endIndex: rel(ternary.endIndex),
        })),
        emptyBraces: all.emptyBraces.filter((index) => live(index)).map(rel),
        endsWithObjectKeysCall: bodyEndsWithObjectKeysCall(bodyView, calls),
    };
}
// ---------------------------------------------------------------------------
// Guard helpers. Each answers: does the live body already neutralise
// this construct for this target? The guards themselves are found
// in the parse tree (the keyword guard shapes, atoms and ternaries
// of the prepared source); the polarity of a guard is still read
// from the found condition's own text, and the reach of a chain or
// ternary branch is still bounded by expressionBoundary over the
// body view, whose positions the tree constructs share.
// ---------------------------------------------------------------------------
// A zero-guard atom for `divisor` inside a condition: returns its
// polarity — "safe" when the atom being true means the divisor is
// non-zero, "unsafe" when the atom being true means it is zero —
// or null when the condition holds no zero-guard atom for it.
function zeroGuardPolarity(cond, divisor) {
    const d = escapeRegExp(divisor.trim());
    if (new RegExp(`(?:${d}\\s*(?:===|==)\\s*0|0\\s*(?:===|==)\\s*${d}|!\\s*${d}\\b)`).test(cond))
        return "unsafe";
    if (new RegExp(`(?:${d}\\s*(?:!==|!=)\\s*0|${d}\\s*>\\s*0)`).test(cond))
        return "safe";
    return null;
}
function lengthGuardPolarity(cond, arrayExpr) {
    const a = escapeRegExp(arrayExpr.trim());
    const m = cond.match(new RegExp(`${a}\\s*\\.\\s*length\\s*(===|==|!==|!=|>=|<=|>|<)\\s*(\\d+)`));
    if (m) {
        const rhs = Number(m[2]);
        if ((m[1] === "===" || m[1] === "==") && rhs === 0)
            return "unsafe";
        if ((m[1] === "===" || m[1] === "==") && rhs > 0)
            return "safe";
        if ((m[1] === "!==" || m[1] === "!=") && rhs === 0)
            return "safe";
        if (m[1] === ">" && rhs === 0)
            return "safe";
        if (m[1] === ">=" && rhs >= 1)
            return "safe";
        if (m[1] === "<" && rhs <= 1)
            return "unsafe";
        if (m[1] === "<=" && rhs === 0)
            return "unsafe";
        return null;
    }
    if (new RegExp(`!\\s*${a}\\s*\\.\\s*length\\b`).test(cond))
        return "unsafe";
    return null;
}
// Does a condition contain a ternary `?` operator, as opposed to an
// optional chain (`?.`) or a nullish coalescing (`??`)?
function hasTernaryOperator(cond) {
    return cond.replace(/\?\./g, " ").replace(/\?\?/g, " ").includes("?");
}
// The end of the expression that starts at `from`: the first comma,
// semicolon or ternary colon at the same nesting level, a closing
// bracket that closes an enclosing construct, or (when `stopAtOrOr`)
// a `||` — an && chain's right-hand side does not extend past a
// `||`, because the construct after it runs when the chain was
// false. A construct only counts as guarded by a chain or ternary
// branch when it sits before this boundary: anything past it is a
// separate argument, declarator or branch, evaluated on its own.
function expressionBoundary(body, from, stopAtOrOr) {
    let depth = 0;
    for (let k = from; k < body.length; k += 1) {
        const ch = body[k];
        if ("([{".includes(ch))
            depth += 1;
        else if (")]}".includes(ch)) {
            if (depth === 0)
                return k;
            depth -= 1;
        }
        else if (depth === 0 && (ch === "," || ch === ";" || ch === ":"))
            return k;
        else if (depth === 0 && stopAtOrOr && ch === "|" && body[k + 1] === "|")
            return k;
    }
    return body.length;
}
// Does a guard for the target actually control the construct at
// `constructIndex`? Presence is not enough: a check that sits after
// the construct, assigns its result to a variable, or branches
// without exiting does not neutralise anything. A guard counts only
// in a controlling form:
//   - a guard clause before the construct whose branch returns or
//     throws (`if (b === 0) return null; ... a / b`), where falling
//     past the clause means the guard condition was false — so the
//     atom must have unsafe polarity (the condition being true
//     means danger), sound for ||-compounds of the atom, not for
//     &&-compounds, and the exit must be unconditional in the
//     branch, not nested inside an inner if;
//   - a ternary whose condition holds the atom, with the construct
//     in the branch the atom's polarity makes safe;
//   - a short-circuit chain (`atom && construct` when the atom is
//     safe-true, `atom || construct` when it is unsafe-true);
//   - the construct inside the branch of an `if`/`while` whose whole
//     condition is the atom with safe polarity, or inside the `else`
//     of an `if` whose whole condition is the atom with unsafe
//     polarity.
function guardControls(ctx, constructIndex, polarityOf) {
    // Keyword conditions: the if / while statements of the body,
    // with their branch spans and exit shapes read from the tree.
    for (const guard of ctx.kwGuards) {
        const polarity = polarityOf(guard.condText);
        if (!polarity)
            continue;
        if (!guard.isWhile && constructIndex > guard.branchEnd && guard.branchExits) {
            // Guard clause: falling past it means the condition was false,
            // so it only guards when the condition being true means danger
            // (unsafe polarity) — the polarity dual, such as
            // `if (b !== 0) return 0;`, falls through exactly when the
            // divisor is zero and guards nothing. Sound when the atom is
            // the whole condition or part of an ||-compound of it; an
            // &&-compound can fall through with the atom true, and a
            // ternary condition is decided by its branches, not the atom.
            if (polarity === "unsafe" && !guard.condText.includes("&&") &&
                !hasTernaryOperator(guard.condText))
                return true;
        }
        const wholeAtom = !guard.condText.includes("&&") && !guard.condText.includes("||") &&
            !hasTernaryOperator(guard.condText);
        if (constructIndex > guard.branchStart && constructIndex <= guard.branchEnd) {
            if (wholeAtom && polarity === "safe")
                return true;
            continue;
        }
        // else branch
        if (!guard.isWhile && guard.elseStart !== null && guard.elseEnd !== null) {
            if (wholeAtom && polarity === "unsafe" &&
                constructIndex > guard.elseStart && constructIndex <= guard.elseEnd)
                return true;
        }
    }
    // Ternaries and short-circuit chains: the guard atoms of the
    // body, with the operator that follows each one read from the
    // view at the atom's own end.
    const body = ctx.body;
    for (const atom of ctx.atoms) {
        const polarity = polarityOf(atom.text);
        if (!polarity)
            continue;
        let after = atom.endIndex;
        while (after < body.length && /\s/.test(body[after]))
            after += 1;
        const op = body.slice(after, after + 2);
        // The connective immediately before the atom, if any: an atom
        // that is the last operand of an ||-compound does not decide a
        // ternary's then branch, and one in an &&-compound does not
        // decide its else branch or an || chain that follows it.
        let before = atom.startIndex - 1;
        while (before >= 0 && /\s/.test(body[before]))
            before -= 1;
        const prevOp = before >= 1 ? body.slice(before - 1, before + 1) : "";
        if (op.startsWith("?") && body[after + 1] !== "?" && body[after + 1] !== ".") {
            // Ternary: the atom is (part of) the condition of the ternary
            // whose ? follows it. Find that ternary and read the branch
            // the atom's polarity makes safe.
            const ternary = ctx.ternaries.find((candidate) => candidate.questionIndex === after &&
                atom.startIndex >= candidate.condStart && atom.endIndex <= candidate.condEnd);
            if (!ternary)
                continue;
            const colon = ternary.colonIndex;
            if (constructIndex > after && constructIndex < colon &&
                polarity === "safe" && prevOp !== "||")
                return true;
            if (constructIndex > colon && polarity === "unsafe" && prevOp !== "&&") {
                // Construct in the else branch, but only within the ternary
                // expression itself: a comma at the same level starts a
                // separate argument or declarator the ternary does not
                // control, and a closing bracket ends the expression.
                const end = expressionBoundary(body, colon + 1, false);
                if (constructIndex < end)
                    return true;
            }
            continue;
        }
        if (op === "&&" && polarity === "safe" && constructIndex > after) {
            // The construct must sit inside the chain's own expression,
            // not merely later in the statement: a separate call argument
            // after a comma, or anything past a `||` or a ternary colon,
            // is evaluated without the atom holding.
            const end = expressionBoundary(body, after, true);
            if (constructIndex < end)
                return true;
        }
        if (op === "||" && polarity === "unsafe" && prevOp !== "&&" && constructIndex > after) {
            const end = expressionBoundary(body, after, false);
            if (constructIndex < end)
                return true;
        }
    }
    return false;
}
function hasZeroGuardBefore(ctx, constructIndex, divisor) {
    return guardControls(ctx, constructIndex, (cond) => zeroGuardPolarity(cond, divisor));
}
function hasLengthGuardBefore(ctx, constructIndex, arrayExpr) {
    return guardControls(ctx, constructIndex, (cond) => lengthGuardPolarity(cond, arrayExpr));
}
// Any length comparison on the expression anywhere in the body, or
// a !expr.length read: presence is enough for the families that
// ask (they pair it with their own shape), unlike the controlling
// guards above.
function hasLengthGuard(ctx, arrayExpr) {
    const comparisons = new Set(["===", "==", "!==", "!=", ">=", "<=", ">", "<"]);
    return ctx.binaries.some((binary) => comparisons.has(binary.operator) && binary.leftType === "member_expression" &&
        binary.leftObjectText === arrayExpr && binary.leftProperty === "length") ||
        ctx.unaries.some((unary) => unary.operator === "!" && unary.argType === "member_expression" &&
            unary.argObjectText === arrayExpr && unary.argProperty === "length");
}
// A null guard on `prefix` that completes before `beforeIndex`: a
// comparison of the prefix against null or undefined, a !prefix
// read, or the prefix on the left of an && or ??: each read from
// the tree, with the prefix's own text matching exactly, as the
// text checks required the literal prefix.
function hasNullGuardBefore(ctx, beforeIndex, prefix) {
    for (const binary of ctx.binaries) {
        if ((binary.leftType !== "member_expression" && binary.leftType !== "identifier") ||
            binary.leftText !== prefix)
            continue;
        if ((binary.operator === "===" || binary.operator === "==" ||
            binary.operator === "!==" || binary.operator === "!=") &&
            binary.endIndex <= beforeIndex &&
            (binary.rightText === "null" || binary.rightText === "undefined"))
            return true;
        if ((binary.operator === "&&" || binary.operator === "??") &&
            binary.leftEndIndex <= beforeIndex)
            return true;
    }
    return ctx.unaries.some((unary) => unary.operator === "!" && unary.endIndex <= beforeIndex && unary.argText === prefix);
}
// The string literal that starts at or near `index` in the raw source
// (used to read split/replace separators the code view has blanked).
function literalAt(raw, index) {
    const m = raw.slice(index, index + 40).match(/^\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/);
    if (!m)
        return null;
    return m[2].replace(/\\(.)/g, "$1");
}
// ---------------------------------------------------------------------------
// Tree-construct helpers. The rules find the construct they
// fire on in the parse tree (ctx.calls, ctx.binaries and friends,
// built by the shared parser's prepareSource), not in the body
// text: the grammar decides what is a call, an operand or an
// operator, so a name that merely appears in the text — inside a
// longer identifier, or as one side of a different expression —
// is never read as the construct. A method call is a call whose
// callee is a member read (x.sort(...), JSON.parse(...)); a plain
// call is an identifier callee (parseInt(...)).
// ---------------------------------------------------------------------------
function isMethodCall(call, name) {
    return call.calleeName === name && call.calleeObject !== null;
}
function hasMethodCall(ctx, name) {
    return ctx.calls.some((call) => isMethodCall(call, name));
}
function hasMember(ctx, property) {
    return ctx.members.some((member) => member.property === property);
}
// ---------------------------------------------------------------------------
// The rule catalogue. Each rule returns entries of the shape
// { inputClass, assumption, construct, breakingInput } or an empty
// list. Catalogue order is the output order.
// ---------------------------------------------------------------------------
const RULES = [
    {
        ruleId: "json-round-trip-clone",
        detect(ctx) {
            const found = ctx.calls.some((call) => call.calleeObject === "JSON" && call.calleeName === "parse" &&
                call.argCalleeObjects[0] === "JSON" && call.argCalleeNames[0] === "stringify");
            if (!found)
                return [];
            const construct = "JSON.parse(JSON.stringify(...))";
            return [
                { inputClass: "date-to-string", construct, assumption: "Assumes cloned values are plain JSON data, so a Date value stays usable as a date", breakingInput: "An object holding a Date value" },
                { inputClass: "undefined-keys-dropped", construct, assumption: "Assumes no key holds the value undefined, so every key survives the clone", breakingInput: "An object with a key whose value is undefined" },
                { inputClass: "nan-infinity-to-null", construct, assumption: "Assumes numbers are finite JSON numbers, so NaN and Infinity keep their value in the clone", breakingInput: "An object holding NaN or Infinity" },
            ];
        },
    },
    {
        ruleId: "map-parseint",
        detect(ctx) {
            if (!ctx.calls.some((call) => isMethodCall(call, "map") && call.argCount === 1 && call.argTypes[0] === "identifier" && call.argTexts[0] === "parseInt"))
                return [];
            const construct = ".map(parseInt)";
            return [
                { inputClass: "map-radix", construct, assumption: "Assumes a function passed to map is only ever called with the value, so parseInt never sees the index as its radix", breakingInput: "A list with two or more numeric strings" },
                { inputClass: "parseint-truncation", construct, assumption: "Assumes every numeric string is a whole-number string, so parseInt reads all of it", breakingInput: "A numeric string with a fraction or exponent, such as \"1.5\" or \"1e3\"" },
            ];
        },
    },
    {
        ruleId: "parseint-without-radix",
        detect(ctx) {
            if (ctx.calls.some((call) => isMethodCall(call, "map") && call.argCount === 1 && call.argTypes[0] === "identifier" && call.argTexts[0] === "parseInt"))
                return [];
            // A parseInt call whose argument list has no top-level comma has
            // no radix; its reading of the string still stops at the first
            // character it cannot use in a whole number. The first parseInt
            // call whose arguments hold no nested call or grouping is the
            // one read, as the text check read the first parenthesised
            // argument list it could span.
            const candidate = ctx.calls.find((call) => call.calleeName === "parseInt" &&
                call.argTexts.every((text) => !text.includes("(") && !text.includes(")")));
            if (!candidate || candidate.argCount !== 1)
                return [];
            return [
                { inputClass: "parseint-truncation", construct: "parseInt(value) with no radix", assumption: "Assumes every numeric string is a whole-number string, so parseInt reads all of it", breakingInput: "A numeric string with a fraction or exponent, such as \"1.5\" or \"1e3\"" },
            ];
        },
    },
    {
        ruleId: "object-key-dedupe",
        detect(ctx) {
            // Returning Object.keys of a plain object keyed by the values
            // themselves: keys are strings, and integer-like keys are
            // ordered numerically by the engine.
            if (!ctx.calls.some((call) => call.calleeObject === "Object" && call.calleeName === "keys"))
                return [];
            const keyed = ctx.assignments.some((assignment) => assignment.operator === "=" && assignment.leftType === "subscript_expression" &&
                assignment.leftIndexType === "identifier" && assignment.rightText === "true") ||
                ctx.emptyBraces.length > 0 &&
                    ctx.members.some((member) => member.objectText === "Object" && member.property === "keys") &&
                    ctx.subscripts.some((subscript) => subscript.indexType === "identifier" &&
                        (subscript.indexText === "value" || subscript.indexText === "item" || subscript.indexText === "entry"));
            if (!keyed)
                return [];
            const construct = "values stored as plain-object keys, result read back with Object.keys";
            return [
                { inputClass: "type-coercion", construct, assumption: "Assumes values of different types stay distinct as object keys, so 1 and \"1\" are both kept and keep their types", breakingInput: "A list holding the same value in two types, such as 1 and \"1\"" },
                { inputClass: "integer-key-reordering", construct, assumption: "Assumes object keys come back in the order values first appeared, so the result keeps first-appearance order", breakingInput: "A list of numbers out of numeric order, such as [3, 1, 2]" },
            ];
        },
    },
    {
        ruleId: "object-key-count-winner",
        detect(ctx) {
            // Counting into a plain object keyed by the values, then reading
            // a winning key back out of Object.entries / Object.keys.
            const counts = ctx.assignments.some((assignment) => {
                if (assignment.operator !== "=" || assignment.leftType !== "subscript_expression" ||
                    assignment.leftIndexType !== "identifier" || assignment.leftObjectType !== "identifier") {
                    return false;
                }
                const sum = ctx.binaries.find((binary) => binary.startIndex === assignment.rightCoreStartIndex);
                return sum !== undefined && sum.operator === "+" && sum.rightText === "1" &&
                    sum.leftCoreOperator === "||" && sum.leftCoreRightText === "0" &&
                    sum.leftCoreLeftObjectText === assignment.leftObjectText &&
                    sum.leftCoreLeftIndexType === "identifier";
            });
            if (!counts)
                return [];
            if (!ctx.calls.some((call) => call.calleeObject === "Object" &&
                (call.calleeName === "entries" || call.calleeName === "keys")))
                return [];
            if (ctx.endsWithObjectKeysCall)
                return [];
            const construct = "counts stored as plain-object keys, winning key read back as the result";
            return [
                { inputClass: "return-type-coerced-to-string", construct, assumption: "Assumes the winning value keeps its original type when it is read back from an object key", breakingInput: "A list of numbers, where the winner comes back as a string" },
                { inputClass: "tie-broken-by-key-order", construct, assumption: "Assumes object keys are visited in first-appearance order, so a tie is won by the value that appeared first", breakingInput: "A tie between an integer-like value that appeared later and one that appeared first" },
            ];
        },
    },
    {
        ruleId: "sort-without-comparator",
        detect(ctx) {
            if (!ctx.calls.some((call) => isMethodCall(call, "sort") && call.argCount === 0))
                return [];
            const construct = ".sort() with no comparator";
            if (/case|ignoring letter|alphabet/.test(ctx.docLower) && /case|ignoring/.test(ctx.docLower)) {
                return [
                    { inputClass: "case-sensitive-sort", construct, assumption: "Assumes the default sort order matches the case-insensitive order the contract describes", breakingInput: "Names with mixed letter case, such as [\"banana\", \"Cherry\", \"apple\"]" },
                ];
            }
            if (/number|largest|smallest|numeric|descending|ascending/.test(ctx.docLower)) {
                return [
                    { inputClass: "lexicographic-sort", construct, assumption: "Assumes the default sort order is numeric, so numbers order by value rather than as text", breakingInput: "Numbers crossing a digit boundary, such as [10, 9, 80, 4]" },
                ];
            }
            return [];
        },
    },
    {
        ruleId: "mutates-input",
        detect(ctx) {
            const out = [];
            const mutators = new Set(["sort", "splice", "push", "pop", "shift", "unshift", "reverse"]);
            for (const param of ctx.params) {
                const call = ctx.calls.find((candidate) => candidate.calleeObjectType === "identifier" && candidate.calleeObject === param &&
                    candidate.calleeName !== null && mutators.has(candidate.calleeName));
                if (call) {
                    out.push({
                        inputClass: "mutates-input",
                        construct: `${param}.${call.calleeName}(...) called on the caller's value`,
                        assumption: `Assumes calling ${call.calleeName} on the input leaves the caller's value as it was, so the operation works on a copy`,
                        breakingInput: "Any list the caller still needs in its original order or contents afterwards",
                    });
                    break;
                }
            }
            return out;
        },
    },
    {
        ruleId: "leap-year-modulo-four-only",
        detect(ctx) {
            const modFour = ctx.binaries.some((binary) => (binary.operator === "===" || binary.operator === "==") &&
                binary.leftOperator === "%" && binary.leftRightText === "4" && binary.rightText === "0");
            if (!modFour)
                return [];
            if (ctx.binaries.some((binary) => binary.operator === "%" && (binary.rightText === "100" || binary.rightText === "400")))
                return [];
            return [
                { inputClass: "century-rule", construct: "% 4 === 0 with no % 100 or % 400 check", assumption: "Assumes divisibility by 4 is the whole leap-year rule, so century years follow the same rule as other years", breakingInput: "A century year such as 1900 or 2100" },
            ];
        },
    },
    {
        ruleId: "setmonth-overflow",
        detect(ctx) {
            if (!hasMethodCall(ctx, "setMonth"))
                return [];
            return [
                { inputClass: "month-end-overflow", construct: ".setMonth(...)", assumption: "Assumes every month has a day matching the current day of the month, so moving one month forward lands in the next month", breakingInput: "A date on the 31st, or the 30th or 29th when the next month is shorter" },
            ];
        },
    },
    {
        ruleId: "fixed-milliseconds-per-day",
        detect(ctx) {
            const hasConstant = ctx.numbers.some((number) => number.text === "86400000") ||
                ctx.binaries.some((binary) => binary.operator === "*" &&
                    `${binary.leftText}*${binary.rightText}`.replace(/\s+/g, "") === "1000*60*60*24");
            if (!hasConstant)
                return [];
            if (!ctx.binaries.some((binary) => binary.operator === "/"))
                return [];
            return [
                { inputClass: "dst-24h-assumption", construct: "elapsed time divided by a fixed 24-hour day length", assumption: "Assumes every calendar day is exactly 24 hours long, so elapsed time divided by the day length counts calendar days", breakingInput: "A span crossing a daylight-saving change, where a calendar day lasts 23 or 25 hours" },
            ];
        },
    },
    {
        ruleId: "scaled-rounding",
        detect(ctx) {
            const found = ctx.binaries.some((binary) => binary.operator === "/" && binary.rightText === "100" &&
                binary.leftCalleeObject === "Math" && binary.leftCalleeName === "round" &&
                binary.leftArgTexts !== null && binary.leftArgTexts.length >= 1 &&
                binary.leftArgTexts.every((text) => !text.includes(")")) &&
                /\*\s*100/.test(binary.leftArgTexts.join(", ")));
            if (!found)
                return [];
            return [
                { inputClass: "floating-point-halfway", construct: "Math.round(amount * 100) / 100", assumption: "Assumes amount * 100 lands exactly on the halfway value for amounts ending in half a unit, so rounding sees the true halfway case", breakingInput: "An amount such as 1.005 or 1.255, stored slightly under its halfway value" },
            ];
        },
    },
    {
        ruleId: "unrounded-sum",
        detect(ctx) {
            if (!/rounded to two decimal|two decimal places/.test(ctx.docLower))
                return [];
            if (ctx.members.some((member) => member.objectText === "Math" && member.property === "round") || hasMethodCall(ctx, "toFixed"))
                return [];
            if (!hasMethodCall(ctx, "reduce") && !ctx.assignments.some((assignment) => assignment.operator === "+="))
                return [];
            return [
                { inputClass: "unrounded-float-total", construct: "values summed and returned with no rounding step", assumption: "Assumes summing decimal values and returning the total gives the two-decimal total the contract describes, with no rounding step needed", breakingInput: "Prices whose binary float sum carries a representation error, such as 0.1 + 0.2 style values" },
            ];
        },
    },
    {
        ruleId: "deep-dereference-without-guard",
        detect(ctx) {
            const out = [];
            // A chain of at least two links; each link's separator is a
            // plain dot or an optional-chain `?.`. A `?.` link guards
            // exactly the read it introduces; a plain link does not, so a
            // chain like user?.address.postcode still throws when address
            // is missing, and user.address?.postcode still throws when
            // user itself is missing.
            for (const chain of ctx.chains) {
                if (chain.parts.length < 3)
                    continue;
                const root = chain.root;
                if (!ctx.params.includes(root))
                    continue;
                if (["Math", "JSON", "Object", "Array", "String", "Number"].includes(root))
                    continue;
                if (chain.followedByCall)
                    continue; // a method call, not a plain read
                if (chain.parts[chain.parts.length - 1] === "length")
                    continue;
                // The last plain-dot link is the deepest read that can throw
                // on a missing prefix; a fully optional chain cannot throw.
                let lastPlain = -1;
                chain.seps.forEach((sep, i) => { if (sep === ".")
                    lastPlain = i; });
                if (lastPlain === -1)
                    continue;
                const prefix = chain.parts.slice(0, lastPlain + 1).join(".");
                // A null guard on that prefix neutralises the read; a guard
                // on the root alone does not cover a deeper prefix.
                if (hasNullGuardBefore(ctx, chain.startIndex, prefix))
                    continue;
                const chainText = chain.parts[0] + chain.seps.map((sep, i) => sep + chain.parts[i + 1]).join("");
                out.push({
                    inputClass: "missing-address",
                    construct: chainText,
                    assumption: `Assumes ${prefix} is always present, so reading ${chainText} never meets a missing link`,
                    breakingInput: `A value where ${prefix} is missing`,
                });
                break;
            }
            return out;
        },
    },
    {
        ruleId: "division",
        detect(ctx) {
            const out = [];
            const seen = new Set();
            const push = (entry) => {
                if (seen.has(entry.inputClass))
                    return;
                seen.add(entry.inputClass);
                out.push(entry);
            };
            // Divisions in the order their operator appears, the order
            // the text check read them in. A division whose divisor is
            // parenthesised is not read, as the text check could not span
            // the parenthesis either.
            const divisions = ctx.binaries
                .filter((binary) => binary.operator === "/")
                .sort((a, b) => a.operatorIndex - b.operatorIndex);
            const parenthesisedDivisor = (binary) => ctx.body.slice(binary.operatorIndex + 1).trimStart().startsWith("(");
            // Division by a length: the empty case.
            const lengthDiv = divisions.find((binary) => !parenthesisedDivisor(binary) && binary.rightType === "member_expression" &&
                /^([A-Za-z_$][\w$]*)\.length$/.test(binary.rightText.replace(/\s+/g, "")));
            const lengthRoot = lengthDiv
                ? lengthDiv.rightText.replace(/\s+/g, "").split(".")[0]
                : null;
            if (lengthDiv && lengthRoot && !hasLengthGuardBefore(ctx, lengthDiv.operatorIndex, lengthRoot) && !hasZeroGuardBefore(ctx, lengthDiv.operatorIndex, `${lengthRoot}.length`)) {
                push({ inputClass: "empty-array", construct: `division by ${lengthRoot}.length`, assumption: `Assumes ${lengthRoot} is never empty, so dividing by its length never divides by zero`, breakingInput: "An empty list" });
                // A summed total divided by the length can overflow on the
                // way: the reduce-sum shape is the covered form.
                if (hasMethodCall(ctx, "reduce")) {
                    push({ inputClass: "sum-overflow", construct: "a reduce-summed total divided by the length", assumption: "Assumes the running total stays within the finite number range while it is summed, before the division brings it back down", breakingInput: "Very large finite values, such as [1e308, 1e308], whose total overflows first" });
                }
            }
            // Division by a caller-supplied value, where the contract
            // promises a result for the zero case.
            const paramDiv = divisions.find((binary) => !parenthesisedDivisor(binary) && binary.rightType === "identifier" &&
                ctx.params.includes(binary.rightText));
            if (paramDiv) {
                const divisor = paramDiv.rightText;
                const docPromisesZeroCase = /when[^.]*\bis 0\b|when[^.]*equals 0|if[^.]*\bis 0\b/.test(ctx.docLower);
                if (docPromisesZeroCase && !hasZeroGuardBefore(ctx, paramDiv.operatorIndex, divisor)) {
                    push({
                        inputClass: divisor === "total" ? "zero-total" : "zero-divisor",
                        construct: `division by the parameter ${divisor}`,
                        assumption: `Assumes ${divisor} is never zero, so the division always produces the value the contract describes`,
                        breakingInput: `A call with ${divisor} equal to zero`,
                    });
                }
            }
            return out;
        },
    },
    {
        ruleId: "split-constructs",
        detect(ctx) {
            const out = [];
            const seen = new Set();
            const push = (entry) => {
                if (seen.has(entry.inputClass))
                    return;
                seen.add(entry.inputClass);
                out.push(entry);
            };
            // Locate .split calls in the parse tree; read the separator
            // literal from the raw body at the same offset.
            for (const call of ctx.calls.filter((candidate) => isMethodCall(candidate, "split"))) {
                const sep = literalAt(ctx.rawBody, call.openParenIndex + 1);
                if (sep === null)
                    continue;
                const dotIndex = call.calleeNameIndex - 1;
                const afterStart = ctx.body[dotIndex] === "." ? dotIndex : call.calleeNameIndex;
                const after = ctx.body.slice(afterStart, afterStart + 400);
                if (sep === " ") {
                    if (/\.split\s*\([^)]*\)\s*\.\s*length/.test(after) ||
                        /=\s*[A-Za-z_$][\w$]*(?:\s*\.\s*\w+\s*\([^)]*\))*\s*\.split\s*\([^)]*\)/.test(ctx.body) && false) {
                        // counted directly — handled below by the length check
                    }
                    if (/\.split\s*\([^)]*\)\s*\.\s*length/.test(after)) {
                        const construct = ".split(\" \").length";
                        push({ inputClass: "empty-text", construct, assumption: "Assumes splitting any text on a space yields at least one word, so empty text still counts as a word", breakingInput: "Empty text" });
                        push({ inputClass: "repeated-spaces", construct, assumption: "Assumes words are separated by exactly one space, so a repeated space never creates an empty word that gets counted", breakingInput: "Text with two spaces in a row" });
                        push({ inputClass: "leading-trailing-spaces", construct, assumption: "Assumes text has no leading or trailing space, so no empty first or last word gets counted", breakingInput: "Text starting or ending with a space" });
                        push({ inputClass: "non-space-whitespace", construct, assumption: "Assumes the literal space is the only separator between words, so tabs and newlines separate words too", breakingInput: "Text with a tab or newline between words" });
                    }
                    // Split stored in a variable, then a fixed part read and
                    // itself indexed: the missing-part and empty-part family.
                    const stored = ctx.rawFull.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=[^;]*\.split\s*\(/);
                    const directIndex = /\.split\s*\([^)]*\)\s*\[\s*(\d+)\s*\]\s*\[\s*0\s*\]/.test(after);
                    let storedIndex = false;
                    if (stored) {
                        const usePattern = new RegExp(`${escapeRegExp(stored[1])}\\s*\\[\\s*(\\d+)\\s*\\]\\s*\\[\\s*0\\s*\\]`);
                        storedIndex = usePattern.test(ctx.body);
                    }
                    if (directIndex || storedIndex) {
                        const construct = "a fixed part of .split(\" \") read and indexed with no length check";
                        push({ inputClass: "missing-second-part", construct, assumption: "Assumes the text always has at least two space-separated parts, so reading the second part is always safe", breakingInput: "Text with fewer than two parts, such as a single word" });
                        push({ inputClass: "repeated-space-empty-part", construct, assumption: "Assumes no part is ever empty, so a repeated space never makes the second part an empty string whose first character is missing", breakingInput: "Text with two spaces in a row" });
                    }
                }
                else if (sep === "") {
                    if (ctx.calls.some((candidate) => isMethodCall(candidate, "reverse") && candidate.argCount === 0)) {
                        push({ inputClass: "surrogate-pair-reversal", construct: ".split(\"\").reverse()", assumption: "Assumes one string element is one character, so reversing the elements reverses the characters", breakingInput: "Text holding a character outside the basic multilingual plane, such as an emoji" });
                    }
                }
                else if (sep === ",") {
                    if (/quote|csv|comma-separated/.test(ctx.docLower) && /return[^;]*\.split/.test(ctx.body)) {
                        push({ inputClass: "quoted-comma-field", construct: ".split(\",\") returned as the fields", assumption: "Assumes a comma always separates fields, so a comma inside a quoted field never appears", breakingInput: "A line with a quoted field that contains a comma" });
                    }
                }
                else if (sep === "=") {
                    if (/\[\s*1\s*\]/.test(after)) {
                        push({ inputClass: "equals-in-value-truncated", construct: "a pair split on \"=\" with index 1 read as the value", assumption: "Assumes a value never contains an \"=\" of its own, so splitting on every \"=\" and taking index 1 keeps the whole value", breakingInput: "A pair whose value contains \"=\", such as token=abc=def" });
                        if (!/decodeURIComponent/.test(ctx.body) && /percent-decod|decoded/.test(ctx.docLower)) {
                            push({ inputClass: "value-not-percent-decoded", construct: "values taken from the split with no decodeURIComponent step", assumption: "Assumes values arrive already decoded, so percent-encoded characters need no decoding step", breakingInput: "A value with percent-encoded characters, such as Jane%20Doe" });
                        }
                    }
                }
                else if (sep === ".") {
                    if (/\[\s*1\s*\]/.test(after)) {
                        const construct = ".split(\".\")[1]";
                        push({ inputClass: "multiple-dots", construct, assumption: "Assumes a name contains exactly one dot, so the segment after the first dot is the extension", breakingInput: "A name with several dots, such as archive.tar.gz" });
                        push({ inputClass: "no-dot", construct, assumption: "Assumes a name always contains a dot, so index 1 always holds an extension", breakingInput: "A name with no dot at all" });
                        push({ inputClass: "dotfile", construct, assumption: "Assumes a dot at the start of a name is a separator like any other, so a dotfile has an extension after its first dot", breakingInput: "A dotfile such as .gitignore" });
                    }
                }
                else if (sep === "/") {
                    if (/\[\s*2\s*\]/.test(after)) {
                        push({ inputClass: "protocol-assumed", construct: ".split(\"/\")[2]", assumption: "Assumes the text always starts with a protocol, so the host always sits at index 2", breakingInput: "A URL with no protocol, such as example.com/path" });
                        if (/without any port|without a port|no port/.test(ctx.docLower) && !/split\s*\(\s*['"]:['"]/.test(ctx.full) && !/:\d|port/.test(ctx.body.replace(/split/g, ""))) {
                            push({ inputClass: "port-not-stripped", construct: ".split(\"/\")[2] returned whole", assumption: "Assumes the host segment never carries a port, so returning it whole gives the domain on its own", breakingInput: "A URL with a port, such as https://example.com:8080/x" });
                        }
                    }
                }
            }
            // split on a caller-supplied word, counted by length: substring
            // counting rather than whole-word counting.
            if (ctx.calls.some((call) => isMethodCall(call, "split") && call.argCount >= 1 && call.argTypes[0] === "identifier" && call.parentProperty === "length")) {
                push({ inputClass: "substring-not-whole-word", construct: ".split(word).length used as an occurrence count", assumption: "Assumes occurrences of the word only ever appear as whole words, so counting split pieces counts whole-word occurrences", breakingInput: "Text where the word appears inside another word" });
                if (/case-insensitive/.test(ctx.docLower) && !hasMember(ctx, "toLowerCase") && !hasMember(ctx, "toUpperCase")) {
                    push({ inputClass: "case-sensitive-count", construct: ".split(word) with no case folding", assumption: "Assumes occurrences always match the case of the search word, so a case-sensitive split finds them all", breakingInput: "Text where the word appears in a different letter case" });
                }
            }
            return out;
        },
    },
    {
        ruleId: "indexof-lookup",
        detect(ctx) {
            if (!hasMethodCall(ctx, "indexOf"))
                return [];
            return [
                { inputClass: "nan-lookup", construct: ".indexOf(...)", assumption: "Assumes indexOf can find any value that is in the list, so a present value is never reported absent", breakingInput: "A list holding NaN, searched for NaN" },
            ];
        },
    },
    {
        ruleId: "date-field-reads",
        detect(ctx) {
            const out = [];
            const monthCalls = ctx.calls.filter((call) => isMethodCall(call, "getMonth"));
            const yearCalls = ctx.calls.filter((call) => isMethodCall(call, "getFullYear"));
            // A getMonth read is adjusted when it is the left side of a
            // "+ 1", or when a "+ 1 +" chain earlier in its statement
            // feeds it; both shapes are read from the tree and the
            // statement text before the call.
            const adjusted = monthCalls.some((call) => (call.parentOperator === "+" && call.parentSide === "left" && call.parentSiblingText === "1") ||
                (() => {
                    const before = ctx.body.slice(0, call.calleeNameIndex);
                    const segment = before.slice(Math.max(before.lastIndexOf("\n"), before.lastIndexOf(";")) + 1);
                    return /\+\s*1\s*\+[^\n;]*$/.test(segment);
                })());
            if (monthCalls.length > 0 && !adjusted) {
                out.push({ inputClass: "zero-indexed-month", construct: ".getMonth() used with no + 1", assumption: "Assumes getMonth returns the human month number from 1 to 12, so it can be used as the month as it stands", breakingInput: "Any date, where the month comes out one behind, and month 00 for January" });
                const yearPadded = hasMember(ctx, "padStart") &&
                    /(?:year|fullYear)[^;]*padStart/i.test(ctx.body);
                if (yearCalls.length > 0 && hasMember(ctx, "padStart") && !yearPadded) {
                    out.push({ inputClass: "year-not-padded", construct: "the year from getFullYear used unpadded while month and day are padded", assumption: "Assumes the year always renders as four digits on its own, so only the month and day need padding", breakingInput: "A date in a year before 1000" });
                }
            }
            const yearDiff = ctx.binaries.some((binary) => binary.operator === "-" &&
                (binary.leftCalleeName === "getFullYear" || binary.rightCalleeName === "getFullYear" ||
                    /(?:^|\.)getFullYear$/.test(binary.rightText.replace(/\s+/g, ""))));
            if (yearCalls.length >= 2 && yearDiff && !hasMethodCall(ctx, "getMonth") && !hasMethodCall(ctx, "getDate")) {
                out.push({ inputClass: "birthday-boundary", construct: "age as a difference of getFullYear values with no month or day comparison", assumption: "Assumes age is just the difference between the calendar years, so this year's birthday has always already happened", breakingInput: "A person whose birthday is still ahead in the current year" });
            }
            return out;
        },
    },
    {
        ruleId: "middle-index-without-sort",
        detect(ctx) {
            const found = ctx.calls.some((call) => call.calleeObject === "Math" && call.calleeName === "floor" &&
                call.argOperators[0] === "/" && call.argRightTexts[0] === "2" &&
                (call.argTexts[0] ?? "").includes(".length"));
            if (!found)
                return [];
            if (hasMethodCall(ctx, "sort"))
                return [];
            const construct = "the element at Math.floor(length / 2) returned with no sort";
            return [
                { inputClass: "unsorted-input", construct, assumption: "Assumes the list arrives already sorted, so the middle element is the median", breakingInput: "An unsorted list, such as [3, 1, 2]" },
                { inputClass: "even-length", construct, assumption: "Assumes the list always has odd length, so there is always a single middle element", breakingInput: "A list with even length, such as [1, 2, 3, 4]" },
            ];
        },
    },
    {
        ruleId: "string-slice-truncation",
        detect(ctx) {
            if (!ctx.calls.some((call) => isMethodCall(call, "slice") && call.argCount >= 2 && call.argTexts[0] === "0"))
                return [];
            if (!ctx.binaries.some((binary) => (binary.operator === "<" || binary.operator === "<=") && binary.leftText.replace(/\s+/g, "").endsWith(".length")))
                return [];
            return [
                { inputClass: "surrogate-pair-split", construct: ".slice(0, maxLength) on text", assumption: "Assumes one string element is one character, so slicing to a length cuts between characters", breakingInput: "Text holding an emoji or another character outside the basic multilingual plane at the cut point" },
            ];
        },
    },
    {
        ruleId: "hex-slice-offsets",
        detect(ctx) {
            if (!ctx.calls.some((call) => call.calleeName === "parseInt"))
                return [];
            if (!ctx.calls.some((call) => call.argCount >= 2 && call.argTexts[call.argCount - 1] === "16"))
                return [];
            if (!ctx.calls.some((call) => isMethodCall(call, "slice") && call.argCount === 2 && call.argTexts[0] === "1" && call.argTexts[1] === "3"))
                return [];
            const out = [];
            if (/or not|without|no leading/.test(ctx.docLower) || /accepts the leading/.test(ctx.docLower)) {
                out.push({ inputClass: "leading-hash-assumed", construct: ".slice(1, 3) and fixed offsets from index 1", assumption: "Assumes the text always starts with a leading \"#\", so slicing from index 1 starts at the first digit", breakingInput: "A colour with no leading \"#\", such as ff0000" });
            }
            if (/shorthand|3-digit|three/.test(ctx.docLower)) {
                out.push({ inputClass: "shorthand-not-expanded", construct: "fixed two-digit slices .slice(1, 3), .slice(3, 5), .slice(5, 7)", assumption: "Assumes the colour always has six digits, so fixed two-digit slices line up with the channels", breakingInput: "The 3-digit shorthand form, such as #fff" });
            }
            return out;
        },
    },
    {
        ruleId: "modulo-shapes",
        detect(ctx) {
            const out = [];
            if (ctx.binaries.some((binary) => (binary.operator === "===" || binary.operator === "==") &&
                binary.leftCoreOperator === "%" && binary.leftCoreRightText === "2" &&
                binary.rightText === "1")) {
                out.push({ inputClass: "negative-modulo", construct: "% 2 === 1", assumption: "Assumes the remainder of an odd number divided by 2 is always 1, whatever the sign", breakingInput: "A negative odd number, such as -3" });
            }
            const hasMod12 = ctx.binaries.some((binary) => binary.operator === "%" && binary.rightCoreText === "12");
            const mod12Guarded = ctx.binaries.some((binary) => (binary.operator === "||" || binary.operator === "|") &&
                binary.leftCoreOperator === "%" && binary.leftCoreRightText === "12");
            if (hasMod12 && !mod12Guarded) {
                if (ctx.identifiers.some((identifier) => identifier.text.includes("hours") || identifier.text.includes("h12"))) {
                    out.push({ inputClass: "midnight-noon-zero-hour", construct: "hours % 12 with no zero-to-12 step", assumption: "Assumes hours % 12 gives the 12-hour clock hour, so midnight and noon render as 12", breakingInput: "Hour 0 (midnight) or hour 12 (noon)" });
                    if (/zero-padded|padded/.test(ctx.docLower) && !hasMember(ctx, "padStart")) {
                        out.push({ inputClass: "minutes-not-padded", construct: "minutes interpolated with no padStart", assumption: "Assumes minutes always render as two digits, so no padding step is needed", breakingInput: "Single-digit minutes, such as 5" });
                    }
                }
            }
            const hasMod24 = ctx.binaries.some((binary) => binary.operator === "%" && binary.rightCoreText === "24");
            const hasSecondsPerHour = ctx.numbers.some((number) => number.text === "3600");
            if (hasMod24 && hasSecondsPerHour) {
                if (/exceed 24|may exceed|total number of whole hours/.test(ctx.docLower)) {
                    out.push({ inputClass: "hours-wrap-at-24", construct: "whole hours taken % 24", assumption: "Assumes a duration never reaches a full day, so taking the hours % 24 keeps the total", breakingInput: "A duration of a day or more, such as 25 hours" });
                }
            }
            return out;
        },
    },
    {
        ruleId: "filter-boolean",
        detect(ctx) {
            if (!ctx.calls.some((call) => isMethodCall(call, "filter") && call.argCount === 1 && call.argTypes[0] === "identifier" && call.argTexts[0] === "Boolean"))
                return [];
            return [
                { inputClass: "falsy-values-removed", construct: ".filter(Boolean)", assumption: "Assumes the only values to remove are the ones Boolean rejects, so 0, false and \"\" are removed along with null and undefined", breakingInput: "A list holding 0, false or \"\" alongside null and undefined" },
            ];
        },
    },
    {
        ruleId: "or-fallback-on-stored-value",
        detect(ctx) {
            // config[key] || fallback, where both the holder and the
            // fallback are caller-supplied: a stored falsy value reads as
            // absent.
            for (const param of ctx.params) {
                const binary = ctx.binaries.find((candidate) => candidate.operator === "||" && candidate.leftType === "subscript_expression" &&
                    candidate.leftObjectText === param);
                if (binary && binary.rightType === "identifier" && ctx.params.includes(binary.rightText)) {
                    return [
                        { inputClass: "falsy-stored-value", construct: `${param}[key] || fallback`, assumption: "Assumes a stored value is never falsy, so || only ever falls back when the key is absent", breakingInput: "A stored value of 0, false or \"\"" },
                    ];
                }
            }
            return [];
        },
    },
    {
        ruleId: "loose-equality",
        detect(ctx) {
            if (!ctx.binaries.some((binary) => binary.operator === "=="))
                return [];
            if (!/same value and same type|identical|same type/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "loose-equality-coercion", construct: "== comparison", assumption: "Assumes == only matches values that are identical in value and type, so no coercion happens across types", breakingInput: "The string \"1\" compared with the number 1, or null compared with undefined" },
            ];
        },
    },
    {
        ruleId: "binary-search-shape",
        detect(ctx) {
            // A while loop whose condition text (up to the first closing
            // parenthesis, as the text check read it) holds a <=, and the
            // midpoint read Math.floor((lo + hi) / 2) over two identifiers.
            const hasWhileLe = ctx.loops.some((loop) => {
                if (loop.kind !== "while" || loop.conditionText === null)
                    return false;
                const cut = loop.conditionText.indexOf(")");
                const head = cut === -1 ? loop.conditionText : loop.conditionText.slice(0, cut);
                return head.includes("<=");
            });
            if (!hasWhileLe)
                return [];
            const hasMidpoint = ctx.calls.some((call) => call.calleeObject === "Math" && call.calleeName === "floor" &&
                call.argOperators[0] === "/" && call.argRightTexts[0] === "2" &&
                /^\(\s*[A-Za-z_$][\w$]*\s*\+\s*[A-Za-z_$][\w$]*\s*\)$/.test(call.argLeftTexts[0] ?? ""));
            if (!hasMidpoint)
                return [];
            if (!/sorted or not|any list/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "assumes-sorted-input", construct: "a lo/hi/mid search loop", assumption: "Assumes the list is sorted, so halving the search range never walks past a present value, while the contract says any list works", breakingInput: "An unsorted list holding the target away from the halving path" },
            ];
        },
    },
    {
        ruleId: "shallow-spread-merge",
        detect(ctx) {
            if (!ctx.objects.some((object) => object.childCount === 2 && object.spreadTypes.length === 2 &&
                object.spreadTypes.every((type) => type === "identifier")))
                return [];
            if (!/nested/.test(ctx.docLower) || !/key by key|merged/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "shallow-nested-replacement", construct: "{ ...defaults, ...overrides }", assumption: "Assumes merging at the top level merges nested objects too, so an override of one nested key keeps the other nested values", breakingInput: "An override that sets one key of a nested object" },
            ];
        },
    },
    {
        ruleId: "whole-object-dedupe-key",
        detect(ctx) {
            if (!ctx.calls.some((call) => call.calleeObject === "JSON" && call.calleeName === "stringify"))
                return [];
            if (ctx.members.some((member) => member.objectText === "JSON" && member.property === "parse"))
                return [];
            if (!/by (?:their |its |the )?id\b/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "whole-object-key-not-id", construct: "JSON.stringify(item) used as the dedupe key", assumption: "Assumes two records are duplicates exactly when their whole contents match, so keying by the whole record matches keying by id", breakingInput: "Two records sharing an id but differing in another field" },
            ];
        },
    },
    {
        ruleId: "flat-without-depth",
        detect(ctx) {
            if (!ctx.calls.some((call) => isMethodCall(call, "flat") && call.argCount === 0))
                return [];
            if (!/fully|however deep/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "flat-depth-one", construct: ".flat() with no depth", assumption: "Assumes nesting never goes more than one level deep, so a one-level flatten flattens everything", breakingInput: "A list nested two or more levels deep" },
            ];
        },
    },
    {
        ruleId: "map-over-first-array-indexing-second",
        detect(ctx) {
            // Mapping over one list with a two-parameter arrow callback
            // that indexes a second list by the callback's index
            // parameter: the second list is read at positions only the
            // first list's length guarantees.
            let second = null;
            let matched = false;
            for (const call of ctx.calls) {
                if (!isMethodCall(call, "map") || call.calleeObjectType !== "identifier")
                    continue;
                if (call.argTypes[0] !== "arrow_function")
                    continue;
                const callbackParams = call.argCallbackParams[0];
                if (!callbackParams || callbackParams.length !== 2)
                    continue;
                const indexParam = callbackParams[1];
                const read = ctx.subscripts.find((subscript) => subscript.startIndex >= call.argStartIndices[0] &&
                    subscript.startIndex < call.argEndIndices[0] &&
                    subscript.objectType === "identifier" &&
                    subscript.indexType === "identifier" && subscript.indexText === indexParam);
                if (!read)
                    continue;
                // The first structural match is the one read, as the text
                // check read its first match: the filters below apply to
                // it alone.
                matched = true;
                if (ctx.params.includes(read.objectText) && read.objectText !== call.calleeObject) {
                    second = read.objectText;
                }
                break;
            }
            if (!matched || second === null)
                return [];
            if (ctx.members.some((member) => member.objectText === "Math" && member.property === "min") ||
                hasLengthGuard(ctx, second))
                return [];
            if (!/shorter|stops at/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "unequal-length", construct: `mapping over one list while indexing ${second} by the same index`, assumption: `Assumes both lists have the same length, so indexing ${second} by the first list's index never runs past its end`, breakingInput: "Two lists of different lengths" },
            ];
        },
    },
    {
        ruleId: "paging-slice-offset",
        detect(ctx) {
            const call = ctx.calls.find((candidate) => isMethodCall(candidate, "slice") && candidate.argCount >= 2 &&
                candidate.argOperators[0] === "*" &&
                candidate.argLeftTypes[0] === "identifier" && candidate.argRightTypes[0] === "identifier");
            if (!call)
                return [];
            if (!ctx.params.includes(call.argLeftTexts[0]) || !ctx.params.includes(call.argRightTexts[0]))
                return [];
            if (!/numbered from 1|page 1 is the first/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "page-off-by-one", construct: ".slice(page * perPage, ...) with a 1-based page", assumption: "Assumes the 1-based page number works as a 0-based slice offset, so page 1 starts at the first item", breakingInput: "Page 1 of any list" },
            ];
        },
    },
    {
        ruleId: "range-loop-end",
        detect(ctx) {
            const loop = ctx.loops.find((candidate) => candidate.kind === "for" &&
                (candidate.declaredKind === "let" || candidate.declaredKind === "var") &&
                candidate.declaredName !== null && candidate.initValueText !== null &&
                candidate.conditionOperator === "<" &&
                candidate.conditionLeftText === candidate.declaredName &&
                candidate.conditionRightType === "identifier" &&
                candidate.conditionRightText !== null &&
                ctx.params.includes(candidate.conditionRightText));
            if (!loop)
                return [];
            if (!/including both|including the end|inclusive/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "end-excluded", construct: `a loop stopping at ${loop.declaredName} < ${loop.conditionRightText}`, assumption: `Assumes stopping before ${loop.conditionRightText} still includes it, so the end point is part of the result`, breakingInput: "A range whose start equals its end, or any range checked for its end point" },
            ];
        },
    },
    {
        ruleId: "string-replace-first-only",
        detect(ctx) {
            const out = [];
            const call = ctx.calls.find((candidate) => isMethodCall(candidate, "replace"));
            if (call) {
                const pattern = literalAt(ctx.rawBody, call.openParenIndex + 1);
                if (pattern === " ") {
                    out.push({ inputClass: "only-first-space-replaced", construct: ".replace(\" \", ...) with a string pattern", assumption: "Assumes replacing a string pattern replaces every occurrence, so every space is replaced, not just the first", breakingInput: "Text with two or more spaces" });
                    if (/punctuation removed|punctuation/.test(ctx.docLower) && !/\[\^/.test(ctx.rawFull)) {
                        out.push({ inputClass: "punctuation-not-removed", construct: "no character-class removal step anywhere in the function", assumption: "Assumes the input carries no punctuation, so no removal step is needed for the result the contract describes", breakingInput: "Text with punctuation, such as \"Hello, World\"" });
                    }
                }
            }
            return out;
        },
    },
    {
        ruleId: "case-sensitive-email-lookup",
        detect(ctx) {
            if (!hasMethodCall(ctx, "find"))
                return [];
            const emailCompared = ctx.binaries.some((binary) => binary.operator === "===" &&
                (binary.leftProperty === "email" || binary.rightProperty === "email" ||
                    (binary.leftType === "identifier" && binary.leftText === "email") ||
                    (binary.rightType === "identifier" && binary.rightText === "email")));
            if (!emailCompared)
                return [];
            if (!/case-insensitive/.test(ctx.docLower))
                return [];
            if (hasMember(ctx, "toLowerCase"))
                return [];
            return [
                { inputClass: "case-sensitive-email", construct: "an email compared with === and no case folding", assumption: "Assumes email addresses always arrive in the case they were stored in, so an exact comparison finds the record", breakingInput: "A lookup address in a different letter case from the stored one" },
            ];
        },
    },
    {
        ruleId: "permissive-email-check",
        detect(ctx) {
            if (!hasMethodCall(ctx, "includes"))
                return [];
            if (!/exactly one/.test(ctx.docLower))
                return [];
            const includesCount = ctx.calls.filter((call) => isMethodCall(call, "includes")).length;
            if (includesCount < 2)
                return [];
            if (hasMember(ctx, "indexOf") || hasMember(ctx, "split"))
                return [];
            return [
                { inputClass: "over-permissive-check", construct: "a chain of includes checks as the whole validation", assumption: "Assumes containing \"@\" and \".\" somewhere is enough to establish the shape the contract describes, so position and count never matter", breakingInput: "An address with an empty local part, a doubled \"@\", or a dot in the wrong place" },
            ];
        },
    },
    {
        ruleId: "title-case-shape",
        detect(ctx) {
            const upperFirst = ctx.calls.some((call) => call.calleeName === "toUpperCase" && call.argCount === 0 &&
                call.calleeObjectCallName === "charAt" &&
                call.calleeObjectCallArgCount === 1 && call.calleeObjectCallArgTexts !== null &&
                call.calleeObjectCallArgTexts[0] === "0" &&
                call.parentOperator === "+" && call.parentSide === "left");
            if (!upperFirst)
                return [];
            if (ctx.members.some((member) => member.property === "toLowerCase" && member.objectCallName === "slice" &&
                member.objectCallArgCount === 1 && member.objectCallArgTexts !== null &&
                member.objectCallArgTexts[0] === "1"))
                return [];
            if (!/rest of each word in lowercase|rest .*lowercase/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "rest-of-word-not-lowercased", construct: "charAt(0).toUpperCase() + word.slice(1)", assumption: "Assumes the rest of each word already arrives in lowercase, so only the first letter needs changing", breakingInput: "A word in mixed or upper case, such as \"hELLO\"" },
            ];
        },
    },
    {
        ruleId: "partial-clamp",
        detect(ctx) {
            const hasMin = ctx.calls.some((call) => call.calleeObject === "Math" && call.calleeName === "min");
            const hasMax = ctx.calls.some((call) => call.calleeObject === "Math" && call.calleeName === "max");
            if (hasMin && !hasMax && /range 0|from 0|minimum|at least 0|no less than 0/.test(ctx.docLower)) {
                return [
                    { inputClass: "negative-value", construct: "Math.min applying an upper clamp with no lower clamp", assumption: "Assumes values never go below the bottom of the range the contract describes, so only the upper clamp is needed", breakingInput: "A negative value" },
                ];
            }
            // The mirror shape: a lower clamp only, while the contract
            // describes a range with a top the code never enforces.
            if (hasMax && !hasMin && /range|up to|at most|maximum|no more than|upper/.test(ctx.docLower)) {
                return [
                    { inputClass: "above-range-value", construct: "Math.max applying a lower clamp with no upper clamp", assumption: "Assumes values never go above the top of the range the contract describes, so only the lower clamp is needed", breakingInput: "A value above the top of the range the contract describes" },
                ];
            }
            return [];
        },
    },
    {
        ruleId: "prime-loop-start",
        detect(ctx) {
            if (!ctx.loops.some((loop) => loop.kind === "for" &&
                (loop.declaredKind === "let" || loop.declaredKind === "var") &&
                loop.declaratorCount === 1 && loop.initValueText === "2"))
                return [];
            const hasSmallCheck = ctx.ifs.some((clause) => {
                const cut = clause.conditionText.indexOf(")");
                const head = cut === -1 ? clause.conditionText : clause.conditionText.slice(0, cut);
                return /<\s*2/.test(head);
            });
            if (hasSmallCheck)
                return [];
            if (!/0, 1|not prime/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "small-and-negative-inputs", construct: "a divisor loop starting at 2 with no smaller-input check before it", assumption: "Assumes the input is at least 2, so the loop always gets its chance to rule the value out", breakingInput: "0, 1 or a negative number" },
            ];
        },
    },
    {
        ruleId: "palindrome-without-normalisation",
        detect(ctx) {
            if (!hasMethodCall(ctx, "split") || !ctx.calls.some((call) => isMethodCall(call, "reverse") && call.argCount === 0))
                return [];
            if (!/ignoring letter case|ignoring case/.test(ctx.docLower))
                return [];
            if (hasMember(ctx, "toLowerCase") || hasMember(ctx, "replace"))
                return [];
            return [
                { inputClass: "no-normalisation", construct: "the raw text compared with its reverse", assumption: "Assumes the text arrives already normalised, so case, spaces and punctuation never affect the comparison the contract describes", breakingInput: "A phrase whose case, spaces or punctuation differ between the two directions" },
            ];
        },
    },
];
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
                // The runner-case shape the battery starts from: it keeps this
                // id and assumption text and adds concrete args (and an
                // expected value where the contract states one).
                caseTemplate: {
                    id: `${ctx.name}:${rule.ruleId}:${found.inputClass}`,
                    assumption: found.assumption,
                },
            });
        }
    }
    return entries;
}
// Extract the assumptions of one function. The source shapes match the
// runner's: a declaration, a bound function or arrow, or a bare
// function or arrow expression.
export function extractAssumptions(source) {
    const screen = checkPurity(source);
    if (!screen.ok)
        return cantTest(screen.name ?? null, screen);
    // Parse-error policy: a function whose parse subtree contains an
    // ERROR node is turned away, never extracted from.
    if (functionParseError(source) !== null) {
        return cantTest(screen.name, { code: "parse-error", reason: PARSE_ERROR_REASON });
    }
    // The function itself starts at the first character the code view
    // keeps: any leading whitespace or doc comment is context, not code.
    const prepared = prepareSource(source);
    const start = prepared.view.search(/\S/);
    const ctx = functionContext(source, prepared, start === -1 ? 0 : start);
    if (!ctx)
        return cantTest(screen.name, { code: "unsupported-shape", reason: "BlindMerge could not lift this function out to test it on its own yet." });
    return {
        functionName: ctx.name,
        testable: true,
        status: "assumptions listed",
        rejectionCode: null,
        rejectionReason: null,
        assumptions: runRules(ctx),
    };
}
// Extract every top-level function in a module source, in source
// order. Non-function top-level statements (exports and the like) are
// skipped; each function is screened and read on its own. The
// candidate starts are the parser's: declarations, bindings whose
// first declarator holds a function, and named function expressions
// in expression position (a callback argument spanning lines), each
// still gated on sitting at a line start with no enclosing brace
// before it, as the text scan required.
export function extractAll(source) {
    const prepared = prepareSource(source);
    const view = prepared.view;
    const results = [];
    for (const start of prepared.candidates) {
        // Line start only: the candidate must begin a line (whitespace
        // before it on its line is fine), as the scan's anchor required.
        let lineStart = start - 1;
        while (lineStart >= 0 && view[lineStart] !== "\n" && /\s/.test(view[lineStart]))
            lineStart -= 1;
        if (lineStart >= 0 && view[lineStart] !== "\n")
            continue;
        // Top level only: a binding nested inside another function is
        // part of that function, not a separate entry.
        let depth = 0;
        for (let k = 0; k < start; k += 1) {
            if (view[k] === "{")
                depth += 1;
            else if (view[k] === "}")
                depth -= 1;
        }
        if (depth !== 0)
            continue;
        const shape = analyseSource(source.slice(start));
        if (!shape.ok)
            continue;
        // Slice this function's own source: from its start to the end of
        // its body, found by the parse.
        const ctx = functionContext(source, prepared, start);
        if (!ctx)
            continue;
        const screen = checkPurity(source.slice(start, start + ctx.rawFull.length));
        if (!screen.ok) {
            results.push(cantTest(ctx.name, screen));
            continue;
        }
        if (functionParseError(source.slice(start, start + ctx.rawFull.length)) !== null) {
            results.push(cantTest(ctx.name, { code: "parse-error", reason: PARSE_ERROR_REASON }));
            continue;
        }
        results.push({
            functionName: ctx.name,
            testable: true,
            status: "assumptions listed",
            rejectionCode: null,
            rejectionReason: null,
            assumptions: runRules(ctx),
        });
    }
    return results;
}
// Flatten extraction results into the claim shape the precision
// harness scores: one { function, inputClass } per assumption.
export function toHarnessClaims(results) {
    const list = Array.isArray(results) ? results : [results];
    const claims = [];
    for (const result of list) {
        if (!result || !result.testable)
            continue;
        for (const entry of result.assumptions) {
            claims.push({ function: result.functionName, inputClass: entry.inputClass });
        }
    }
    return claims;
}
