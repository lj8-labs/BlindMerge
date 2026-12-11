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
// in the view can be quoted from the original source). Most rules
// now find the construct they fire on in the parse tree itself, via
// the parser's tree queries (collectConstructs): the calls, binary
// expressions, member reads, assignments and numbers of the live
// body, in source order. The rules that still read the view are the
// statement- and pattern-shaped families, and the guard helpers
// below; they move to the tree in the second half of this port.
//
// Scope follows the runner's purity screen (src/runner/purity.js),
// which is reused here unchanged rather than redefined: a function the
// screen turns away is out of scope for the extractor too, and gets an
// explicit "can't test this yet" result with the screen's plain-
// language reason — never a guessed list of assumptions.
import { checkPurity, analyseSource } from "../runner/purity.js";
import { buildCodeView, collectConstructs, functionParseError, PARSE_ERROR_REASON } from "../parser/parse.js";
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
// Matching close bracket for the bracket at `open` in the view.
function matchBracket(view, open) {
    const openCh = view[open];
    const closeCh = openCh === "(" ? ")" : openCh === "{" ? "}" : "]";
    let depth = 0;
    for (let k = open; k < view.length; k += 1) {
        if (view[k] === openCh)
            depth += 1;
        else if (view[k] === closeCh) {
            depth -= 1;
            if (depth === 0)
                return k;
        }
    }
    return view.length - 1;
}
// Split a parameter list on top-level commas; keep plain identifiers
// only (defaults and patterns still yield their leading identifier).
function parseParams(text) {
    const parts = [];
    let depth = 0;
    let current = "";
    for (const ch of text) {
        if ("([{".includes(ch))
            depth += 1;
        if (")]}".includes(ch))
            depth -= 1;
        if (ch === "," && depth === 0) {
            parts.push(current);
            current = "";
        }
        else
            current += ch;
    }
    if (current.trim() !== "")
        parts.push(current);
    return parts
        .map((part) => {
        const m = part.trim().match(/^(?:\.\.\.)?([A-Za-z_$][\w$]*)/);
        return m ? m[1] : null;
    })
        .filter((name) => name !== null);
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
// blanked. Two dead shapes are recognised, both at the body's top
// level: everything after an unconditional return, and everything
// after two guard returns whose conditions are complements of each
// other (for example `x === null || x === undefined` followed by
// `x !== null && x !== undefined` — the complement swaps the
// comparisons and the connectives together).
function complementOf(cond) {
    return cond
        .replace(/===/g, "\u0001").replace(/!==/g, "\u0002")
        .replace(/\|\|/g, "\u0003").replace(/&&/g, "\u0004")
        .replace(/\u0001/g, "!==").replace(/\u0002/g, "===")
        .replace(/\u0003/g, "&&").replace(/\u0004/g, "||");
}
function liveBodyView(view, bodyStart, bodyEnd) {
    const whole = view.slice(bodyStart, bodyEnd + 1);
    // Work on the inner content: the body's own braces would otherwise
    // keep every statement below the top level this scan looks at. The
    // braces are put back afterwards, so lengths and offsets are kept.
    const inner = whole.startsWith("{") && whole.endsWith("}")
        ? whole.slice(1, -1)
        : whole;
    const chars = inner.split("");
    const body = inner;
    // Top-level statement spans, split on semicolons at depth 0 and on
    // closing braces that end a block at depth 0.
    const statements = [];
    let depth = 0;
    let stmtStart = 0;
    for (let k = 0; k < body.length; k += 1) {
        const ch = body[k];
        if (ch === "{" || ch === "(" || ch === "[")
            depth += 1;
        if (ch === "}" || ch === ")" || ch === "]")
            depth -= 1;
        if (depth === 0 && (ch === ";" || ch === "}")) {
            statements.push([stmtStart, k + 1]);
            stmtStart = k + 1;
        }
    }
    if (stmtStart < body.length)
        statements.push([stmtStart, body.length]);
    let deadFrom = -1;
    const guardConditions = [];
    for (const [from, to] of statements) {
        const text = body.slice(from, to).trim();
        if (text === "")
            continue;
        if (/^return\b/.test(text)) {
            deadFrom = to;
            break;
        }
        const guard = text.match(/^if\s*\(([\s\S]*)\)\s*return\b/);
        if (guard) {
            const cond = guard[1].replace(/\s+/g, "");
            if (guardConditions.some((seen) => complementOf(seen) === cond)) {
                deadFrom = to;
                break;
            }
            guardConditions.push(cond);
            continue;
        }
        // Any other statement between guards breaks the exhaustive chain.
        guardConditions.length = 0;
    }
    if (deadFrom >= 0) {
        for (let k = deadFrom; k < chars.length; k += 1) {
            if (chars[k] !== "\n" && chars[k] !== "\r")
                chars[k] = " ";
        }
    }
    const joined = chars.join("");
    return whole.startsWith("{") && whole.endsWith("}")
        ? "{" + joined + "}"
        : joined;
}
// Extract the pieces the rules read for one function whose declaration
// or binding starts at `start` in the original source.
function functionContext(source, start) {
    const view = buildCodeView(source);
    const text = view.slice(start);
    let name = null;
    let paramsOpen = -1;
    const decl = text.match(/^function\s+([A-Za-z_$][\w$]*)\s*\(/);
    const boundFn = text.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\s*(?:[A-Za-z_$][\w$]*)?\s*\(/);
    const boundArrow = text.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?\(/);
    const boundSingle = text.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/);
    if (decl) {
        name = decl[1];
        paramsOpen = start + decl[0].length - 1;
    }
    else if (boundFn) {
        name = boundFn[1];
        paramsOpen = start + boundFn[0].length - 1;
    }
    else if (boundArrow) {
        name = boundArrow[1];
        paramsOpen = start + boundArrow[0].length - 1;
    }
    else if (boundSingle) {
        name = boundSingle[1];
        return finishContext(source, view, start, name, [boundSingle[2]], start + boundSingle[0].length);
    }
    else if (/^(?:async\s+)?function\s*\(/.test(text) || /^(?:async\s+)?\(/.test(text)) {
        name = "fn";
        paramsOpen = start + text.indexOf("(");
    }
    else if (/^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(text)) {
        const m = text.match(/^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/);
        name = "fn";
        return finishContext(source, view, start, name, [m[1]], start + m[0].length);
    }
    else {
        return null;
    }
    const paramsClose = matchBracket(view, paramsOpen);
    const params = parseParams(view.slice(paramsOpen + 1, paramsClose));
    return finishContext(source, view, start, name, params, paramsClose + 1);
}
function finishContext(source, view, start, name, params, afterParams) {
    // Skip whitespace and a possible arrow, then find the body span.
    let cursor = afterParams;
    while (cursor < view.length && /\s/.test(view[cursor]))
        cursor += 1;
    if (view.startsWith("=>", cursor)) {
        cursor += 2;
        while (cursor < view.length && /\s/.test(view[cursor]))
            cursor += 1;
    }
    let bodyStart;
    let bodyEnd;
    let bodyView;
    if (view[cursor] === "{") {
        bodyStart = cursor;
        bodyEnd = matchBracket(view, cursor);
        bodyView = liveBodyView(view, bodyStart, bodyEnd);
    }
    else {
        // Expression body: runs to the end of the supplied source.
        bodyStart = cursor;
        bodyEnd = view.length - 1;
        bodyView = view.slice(bodyStart);
    }
    const fullView = view.slice(start, bodyEnd + 1);
    const doc = docBefore(source, start);
    // Tree queries over the whole supplied source, kept for this
    // function's body span and only where the construct is live: the
    // live body view blanks dead statements to spaces, so a construct
    // whose first character is a space there can never run and is
    // dropped, as the text checks never read it either.
    const all = collectConstructs(source);
    const live = (index) => index >= bodyStart && index <= bodyEnd && bodyView[index - bodyStart] !== " ";
    const rel = (index) => index - bodyStart;
    return {
        name,
        params,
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
        calls: all.calls.filter((call) => live(call.startIndex)).map((call) => ({
            ...call,
            startIndex: rel(call.startIndex),
            calleeNameIndex: rel(call.calleeNameIndex),
            openParenIndex: rel(call.openParenIndex),
            argStartIndices: call.argStartIndices.map(rel),
        })),
        binaries: all.binaries.filter((binary) => live(binary.startIndex)).map((binary) => ({
            ...binary,
            startIndex: rel(binary.startIndex),
            operatorIndex: rel(binary.operatorIndex),
        })),
        members: all.members.filter((member) => live(member.startIndex)).map((member) => ({
            ...member,
            startIndex: rel(member.startIndex),
        })),
        assignments: all.assignments.filter((assignment) => live(assignment.startIndex)).map((assignment) => ({
            ...assignment,
            startIndex: rel(assignment.startIndex),
        })),
        numbers: all.numbers.filter((number) => live(number.startIndex)).map((number) => ({
            ...number,
            startIndex: rel(number.startIndex),
        })),
    };
}
// ---------------------------------------------------------------------------
// Guard helpers. Each answers: does the live body already neutralise
// this construct for this target? Patterns are plain text shapes over
// the code view.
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
// Split a statement list on top-level semicolons and on closing
// braces that end a block at the top level.
function splitTopLevelStatements(text) {
    const statements = [];
    let depth = 0;
    let start = 0;
    for (let k = 0; k < text.length; k += 1) {
        const ch = text[k];
        if ("([{".includes(ch))
            depth += 1;
        if (")]}".includes(ch)) {
            depth -= 1;
            if (depth === 0 && ch === "}") {
                statements.push(text.slice(start, k + 1));
                start = k + 1;
            }
        }
        if (depth === 0 && ch === ";") {
            statements.push(text.slice(start, k + 1));
            start = k + 1;
        }
    }
    if (start < text.length)
        statements.push(text.slice(start));
    return statements;
}
// Does the statement list run a return or throw unconditionally —
// a statement that is itself a return/throw, or a bare block whose
// own statements do? A return nested inside an inner if, loop or
// callback does not count: the branch can fall through past it.
function statementsExitUnconditionally(statements) {
    for (const stmt of statements) {
        const text = stmt.trim();
        if (text === "" || text === ";")
            continue;
        if (/^(?:return|throw)\b/.test(text))
            return true;
        if (text.startsWith("{") && text.endsWith("}")) {
            if (statementsExitUnconditionally(splitTopLevelStatements(text.slice(1, -1))))
                return true;
        }
    }
    return false;
}
// Does a guard clause's branch, spanning [cursor, branchEnd] in the
// body, exit unconditionally whenever the branch is entered?
function branchExitsUnconditionally(body, cursor, branchEnd) {
    const branch = body.slice(cursor, branchEnd + 1);
    const inner = branch.trim().startsWith("{")
        ? branch.slice(branch.indexOf("{") + 1, branch.lastIndexOf("}"))
        : branch;
    return statementsExitUnconditionally(splitTopLevelStatements(inner));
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
function guardControls(body, constructIndex, polarityOf) {
    // Keyword conditions: if / while with a parenthesised condition.
    const kwPattern = /\b(?:if|while)\s*\(/g;
    let km;
    while ((km = kwPattern.exec(body)) !== null) {
        const open = km.index + km[0].length - 1;
        const close = matchBracket(body, open);
        const cond = body.slice(open + 1, close);
        const polarity = polarityOf(cond);
        if (!polarity)
            continue;
        let cursor = close + 1;
        while (cursor < body.length && /\s/.test(body[cursor]))
            cursor += 1;
        let branchEnd;
        if (body[cursor] === "{")
            branchEnd = matchBracket(body, cursor);
        else {
            const semi = body.indexOf(";", cursor);
            branchEnd = semi === -1 ? body.length - 1 : semi;
        }
        const isWhile = body.slice(km.index, km.index + 5) === "while";
        if (!isWhile && constructIndex > branchEnd &&
            branchExitsUnconditionally(body, cursor, branchEnd)) {
            // Guard clause: falling past it means the condition was false,
            // so it only guards when the condition being true means danger
            // (unsafe polarity) — the polarity dual, such as
            // `if (b !== 0) return 0;`, falls through exactly when the
            // divisor is zero and guards nothing. Sound when the atom is
            // the whole condition or part of an ||-compound of it; an
            // &&-compound can fall through with the atom true, and a
            // ternary condition is decided by its branches, not the atom.
            if (polarity === "unsafe" && !cond.includes("&&") &&
                !hasTernaryOperator(cond))
                return true;
        }
        const wholeAtom = polarityOf(cond) !== null &&
            !cond.includes("&&") && !cond.includes("||") &&
            !hasTernaryOperator(cond);
        if (constructIndex > cursor && constructIndex <= branchEnd) {
            if (wholeAtom && polarity === "safe")
                return true;
            continue;
        }
        // else branch
        let elseAt = branchEnd + 1;
        while (elseAt < body.length && /\s/.test(body[elseAt]))
            elseAt += 1;
        if (!isWhile && body.startsWith("else", elseAt) && !/[\w$]/.test(body[elseAt + 4] || "")) {
            let eCursor = elseAt + 4;
            while (eCursor < body.length && /\s/.test(body[eCursor]))
                eCursor += 1;
            let eEnd;
            if (body[eCursor] === "{")
                eEnd = matchBracket(body, eCursor);
            else {
                const semi = body.indexOf(";", eCursor);
                eEnd = semi === -1 ? body.length - 1 : semi;
            }
            if (wholeAtom && polarity === "unsafe" &&
                constructIndex > eCursor && constructIndex <= eEnd)
                return true;
        }
    }
    // Ternaries and short-circuit chains: find guard atoms and read
    // the operator that follows each one.
    const atomPattern = /(?:[A-Za-z_$][\w$]*(?:\s*\.\s*length)?\s*(?:===|==|!==|!=|>=|<=|>|<)\s*\d+|0\s*(?:===|==)\s*[A-Za-z_$][\w$]*|!\s*[A-Za-z_$][\w$]*(?:\s*\.\s*length)?\b)/g;
    let am;
    while ((am = atomPattern.exec(body)) !== null) {
        const polarity = polarityOf(am[0]);
        if (!polarity)
            continue;
        let after = am.index + am[0].length;
        while (after < body.length && /\s/.test(body[after]))
            after += 1;
        const op = body.slice(after, after + 2);
        // The connective immediately before the atom, if any: an atom
        // that is the last operand of an ||-compound does not decide a
        // ternary's then branch, and one in an &&-compound does not
        // decide its else branch or an || chain that follows it.
        let before = am.index - 1;
        while (before >= 0 && /\s/.test(body[before]))
            before -= 1;
        const prevOp = before >= 1 ? body.slice(before - 1, before + 1) : "";
        if (op.startsWith("?") && body[after + 1] !== "?" && body[after + 1] !== ".") {
            // Ternary: the atom is (part of) the condition. Find the colon
            // at the same nesting level and the end of the statement.
            let depth = 0;
            let qDepth = 0;
            let colon = -1;
            let stmtEnd = body.length;
            for (let k = after + 1; k < body.length; k += 1) {
                const ch = body[k];
                if ("([{".includes(ch))
                    depth += 1;
                if (")]}".includes(ch)) {
                    if (depth === 0) {
                        stmtEnd = k;
                        break;
                    }
                    depth -= 1;
                }
                if (depth === 0 && ch === "?")
                    qDepth += 1;
                if (depth === 0 && ch === ":") {
                    if (qDepth === 0) {
                        colon = k;
                        break;
                    }
                    qDepth -= 1;
                }
                if (depth === 0 && ch === ";") {
                    stmtEnd = k;
                    break;
                }
            }
            if (colon === -1)
                continue;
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
function hasZeroGuardBefore(body, constructIndex, divisor) {
    return guardControls(body, constructIndex, (cond) => zeroGuardPolarity(cond, divisor));
}
function hasLengthGuardBefore(body, constructIndex, arrayExpr) {
    return guardControls(body, constructIndex, (cond) => lengthGuardPolarity(cond, arrayExpr));
}
function hasLengthGuard(body, arrayExpr) {
    const a = escapeRegExp(arrayExpr.trim());
    return new RegExp(`${a}\\s*\\.\\s*length\\s*(?:===|==|!==|!=|>=|<=|>|<)`).test(body) ||
        new RegExp(`!\\s*${a}\\s*\\.\\s*length`).test(body);
}
function hasNullGuard(body, prefix) {
    const p = escapeRegExp(prefix.trim());
    return new RegExp(`(?:${p}\\s*(?:===|==)\\s*(?:null|undefined)|${p}\\s*!==\\s*(?:null|undefined)|${p}\\s*!=\\s*(?:null|undefined)|!\\s*${p}\\b|${p}\\s*&&|${p}\\s*\\?\\?)`).test(body);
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
// Tree-construct helpers. The ported rules find the construct they
// fire on in the parse tree (ctx.calls, ctx.binaries and friends,
// built by the shared parser's collectConstructs), not in the body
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
            if (!/Object\s*\.\s*keys\s*\(/.test(ctx.body))
                return [];
            const keyed = /([A-Za-z_$][\w$]*)\s*\[\s*[A-Za-z_$][\w$]*\s*\]\s*=\s*true/.test(ctx.body) ||
                /\{\s*\}/.test(ctx.body) && /Object\s*\.\s*keys/.test(ctx.body) && /\[\s*(?:value|item|entry)\s*\]/.test(ctx.body);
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
            const counts = /([A-Za-z_$][\w$]*)\s*\[\s*[A-Za-z_$][\w$]*\s*\]\s*=\s*\(\s*\1\s*\[\s*[A-Za-z_$][\w$]*\s*\]\s*\|\|\s*0\s*\)\s*\+\s*1/.test(ctx.body);
            if (!counts)
                return [];
            if (!/Object\s*\.\s*(?:entries|keys)\s*\(/.test(ctx.body))
                return [];
            if (/Object\s*\.\s*keys\s*\([^)]*\)\s*;?\s*$/.test(ctx.body.trim()))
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
            const chainPattern = /([A-Za-z_$][\w$]*(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*){2,})/g;
            let m;
            while ((m = chainPattern.exec(ctx.body)) !== null) {
                const chain = m[1].replace(/\s+/g, "");
                const tokens = chain.split(/(\?\.|\.)/);
                const parts = tokens.filter((_, i) => i % 2 === 0);
                const seps = tokens.filter((_, i) => i % 2 === 1);
                const root = parts[0];
                if (!ctx.params.includes(root))
                    continue;
                if (["Math", "JSON", "Object", "Array", "String", "Number"].includes(root))
                    continue;
                const after = ctx.body.slice(m.index + m[0].length).trimStart();
                if (after.startsWith("("))
                    continue; // a method call, not a plain read
                if (parts[parts.length - 1] === "length")
                    continue;
                // The last plain-dot link is the deepest read that can throw
                // on a missing prefix; a fully optional chain cannot throw.
                let lastPlain = -1;
                seps.forEach((sep, i) => { if (sep === ".")
                    lastPlain = i; });
                if (lastPlain === -1)
                    continue;
                const prefix = parts.slice(0, lastPlain + 1).join(".");
                // A null guard on that prefix neutralises the read; a guard
                // on the root alone does not cover a deeper prefix.
                if (hasNullGuard(ctx.body.slice(0, m.index), prefix))
                    continue;
                out.push({
                    inputClass: "missing-address",
                    construct: chain,
                    assumption: `Assumes ${prefix} is always present, so reading ${chain} never meets a missing link`,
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
            if (lengthDiv && lengthRoot && !hasLengthGuardBefore(ctx.body, lengthDiv.operatorIndex, lengthRoot) && !hasZeroGuardBefore(ctx.body, lengthDiv.operatorIndex, `${lengthRoot}.length`)) {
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
                if (docPromisesZeroCase && !hasZeroGuardBefore(ctx.body, paramDiv.operatorIndex, divisor)) {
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
            if (/%\s*2\s*(?:===|==)\s*1/.test(ctx.body)) {
                out.push({ inputClass: "negative-modulo", construct: "% 2 === 1", assumption: "Assumes the remainder of an odd number divided by 2 is always 1, whatever the sign", breakingInput: "A negative odd number, such as -3" });
            }
            if (/%\s*12/.test(ctx.body) && !/\|\|\s*12/.test(ctx.body) && !/%\s*12\s*\)\s*\|\|/.test(ctx.body)) {
                if (/hours|h12/.test(ctx.body)) {
                    out.push({ inputClass: "midnight-noon-zero-hour", construct: "hours % 12 with no zero-to-12 step", assumption: "Assumes hours % 12 gives the 12-hour clock hour, so midnight and noon render as 12", breakingInput: "Hour 0 (midnight) or hour 12 (noon)" });
                    if (/zero-padded|padded/.test(ctx.docLower) && !/padStart/.test(ctx.body)) {
                        out.push({ inputClass: "minutes-not-padded", construct: "minutes interpolated with no padStart", assumption: "Assumes minutes always render as two digits, so no padding step is needed", breakingInput: "Single-digit minutes, such as 5" });
                    }
                }
            }
            if (/\/\s*3600\s*\)?\s*%\s*24/.test(ctx.body) || /%\s*24/.test(ctx.body) && /3600/.test(ctx.body)) {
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
            if (!/while\s*\([^)]*<=[^)]*\)/.test(ctx.body))
                return [];
            if (!/Math\s*\.\s*floor\s*\(\s*\(\s*[A-Za-z_$][\w$]*\s*\+\s*[A-Za-z_$][\w$]*\s*\)\s*\/\s*2\s*\)/.test(ctx.body))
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
            if (!/\{\s*\.\.\.[A-Za-z_$][\w$]*\s*,\s*\.\.\.[A-Za-z_$][\w$]*\s*\}/.test(ctx.body))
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
            const m = ctx.body.match(/([A-Za-z_$][\w$]*)\s*\.\s*map\s*\(\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*([A-Za-z_$][\w$]*)\s*\)\s*=>[^)]*?([A-Za-z_$][\w$]*)\s*\[\s*\2\s*\]/);
            if (!m)
                return [];
            const second = m[3];
            if (!ctx.params.includes(second) || second === m[1])
                return [];
            if (/Math\s*\.\s*min/.test(ctx.body) || hasLengthGuard(ctx.body, second))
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
            const m = ctx.body.match(/for\s*\(\s*(?:let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]+;\s*\1\s*<\s*([A-Za-z_$][\w$]*)\s*;/);
            if (!m || !ctx.params.includes(m[2]))
                return [];
            if (!/including both|including the end|inclusive/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "end-excluded", construct: `a loop stopping at ${m[1]} < ${m[2]}`, assumption: `Assumes stopping before ${m[2]} still includes it, so the end point is part of the result`, breakingInput: "A range whose start equals its end, or any range checked for its end point" },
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
            if (!/\.find\s*\(/.test(ctx.body))
                return [];
            if (!/\.email\s*===|===\s*[A-Za-z_$][\w$]*\s*;?\s*\)/.test(ctx.body) && !/email\s*===/.test(ctx.body))
                return [];
            if (!/case-insensitive/.test(ctx.docLower))
                return [];
            if (/toLowerCase/.test(ctx.body))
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
            if (!/charAt\s*\(\s*0\s*\)\s*\.\s*toUpperCase\s*\(\s*\)\s*\+/.test(ctx.body))
                return [];
            if (/slice\s*\(\s*1\s*\)\s*\.\s*toLowerCase/.test(ctx.body))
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
            if (!/for\s*\(\s*(?:let|var)\s+[A-Za-z_$][\w$]*\s*=\s*2\s*;/.test(ctx.body))
                return [];
            if (/if\s*\([^)]*<\s*2/.test(ctx.body))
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
    const view = buildCodeView(source);
    const start = view.search(/\S/);
    const ctx = functionContext(source, start === -1 ? 0 : start);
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
// skipped; each function is screened and read on its own.
export function extractAll(source) {
    const view = buildCodeView(source);
    const results = [];
    const pattern = /(?:^|\n)\s*(function\s+[A-Za-z_$][\w$]*\s*\(|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>))/g;
    let m;
    while ((m = pattern.exec(view)) !== null) {
        const start = m.index + m[0].length - m[1].length;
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
        // its body, found by brace matching on the view.
        const ctx = functionContext(source, start);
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
