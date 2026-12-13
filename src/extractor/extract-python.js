// Deterministic assumption extractor for Python: the Python half
// of src/extractor/extract.js, returning the same ExtractionResult
// shape in the same assumption shape, so the layers above the
// engine (claims, scoring, later the battery) consume a Python
// result exactly as they consume a JavaScript one.
//
//   extractPythonAssumptions(source) -> result for one function
//   extractAllPython(source)         -> results for every top-level
//                                       def in a module source, in
//                                       source order
//
// Everything here is a fixed rule over code constructs, read from
// the Python parse tree (src/parser/python.js). There is no model
// call, no randomness and no clock read anywhere in this path: the
// same source always produces identical output, entry for entry, in
// a fixed order (catalogue order, then source position).
//
// How the JavaScript extractor's machinery maps across:
//
//   - The code view is not needed. The JavaScript extractor blanks
//     comments and literal text out of a view because its rules
//     began as text checks; these rules read the parse tree from
//     the start, and the parse already decides what is a string,
//     what is a comment and what is code, so literal text is never
//     read as a construct.
//   - The doc comment is the docstring: the string literal that
//     opens the function body. Contract-driven families (the ones
//     that fire only when the contract describes the behaviour the
//     construct falls short of) read it exactly as the JavaScript
//     families read the doc comment.
//   - The purity screen is the Python screen
//     (src/runner/purity-python.js), reused unchanged: a function
//     the screen turns away is out of scope here too and gets the
//     same "can't test this yet" result, never a guessed list.
//   - Guard awareness carries over: a construct with a guard that
//     neutralises it (a zero check before a division, a sort
//     before a middle read) produces no entry.
//
// The launch rule set is 26 rules. Where a JavaScript family has a
// Python construct that means the same thing, the rule keeps the
// JavaScript rule id and input classes (split-constructs,
// division, mutates-input, or-fallback-on-stored-value,
// middle-index-without-sort, paging-slice-offset,
// palindrome-without-normalisation, unrounded-sum,
// flat-without-depth, leap-year-modulo-four-only,
// title-case-shape). The rest are Python's own families, for
// constructs JavaScript does not have or spells differently:
// the mutable default argument, the shallow copy module call,
// built-in round's banker's rounding, zip truncation, the
// bool() conversion of a string, and the rest below.
//
// Two deliberate precision choices, recorded so the gate card can
// judge them rather than discover them:
//
//   - The division rule lists the empty-list case only. The
//     JavaScript rule also lists a sum-overflow case for a
//     reduce-summed total divided by a length; Python's sum()
//     is a single builtin call, not a visible accumulation the
//     rule could point at, so no Python entry is emitted for it.
//   - The mutates-input rule is contract-driven here (it fires
//     only when the docstring promises the input is left
//     unchanged), where the JavaScript rule fires on the
//     construct alone. Python code mutates its arguments as an
//     ordinary idiom (a basket a caller hands over to be filled),
//     so the construct alone is not evidence of a broken
//     assumption; the broken promise is.
//
// The adapter stage this lands is recorded in
// src/language/python.js: the Python adapter object is assembled
// and registered by the runner shim card, when the values and
// execute stages exist; this module is the extract stage it will
// bind.
import { parsePython, walkPython, functionParseErrorPython, } from "../parser/python.js";
import { PARSE_ERROR_REASON } from "../parser/parse.js";
import { checkPythonPurity, parameterNames, } from "../runner/purity-python.js";
function field(node, name) {
    return node.childForFieldName(name);
}
function isIdentifier(node, text) {
    return node !== null && node.type === "identifier" &&
        (text === undefined || node.text === text);
}
// The value of a plain string literal: the joined string_content
// children. Null for anything else, including an f-string (which
// carries interpolation children) and a string with escapes the
// content nodes do not spell out plainly; the rules that read a
// separator or a vowel set only ever need the plain form.
function stringValue(node) {
    if (node === null || node.type !== "string")
        return null;
    let out = "";
    for (const child of node.namedChildren) {
        if (child.type === "string_content")
            out += child.text;
        else if (child.type === "interpolation" || child.type === "escape_sequence")
            return null;
    }
    return out;
}
// The integer a literal spells, including a negated literal
// (-2 is a unary_operator over an integer in this grammar).
function intValue(node) {
    if (node === null)
        return null;
    if (node.type === "integer") {
        const value = Number.parseInt(node.text, 10);
        return Number.isNaN(value) ? null : value;
    }
    if (node.type === "unary_operator") {
        const argument = field(node, "argument");
        const inner = intValue(argument);
        if (inner === null)
            return null;
        const operator = node.children.find((child) => !child.isNamed);
        return operator !== undefined && operator.text === "-" ? -inner : null;
    }
    return null;
}
// The root identifier an attribute chain stands on: day.month is
// rooted at "day"; a chain rooted at a call or a subscript has no
// plain root and returns null.
function attributeRoot(node) {
    let current = node;
    while (current.type === "attribute") {
        const object = field(current, "object");
        if (object === null)
            return null;
        current = object;
    }
    return current.type === "identifier" ? current.text : null;
}
// The parts of a slice subscript: the expressions before the first
// colon (lower), between the colons (upper) and after the second
// colon (step), each null when absent.
function sliceParts(slice) {
    const parts = {
        lower: null,
        upper: null,
        step: null,
    };
    let colons = 0;
    for (const child of slice.children) {
        if (child.type === ":") {
            colons += 1;
            continue;
        }
        if (!child.isNamed)
            continue;
        if (colons === 0)
            parts.lower = child;
        else if (colons === 1)
            parts.upper = child;
        else
            parts.step = child;
    }
    return parts;
}
function parseCall(node) {
    const callee = field(node, "function");
    const argumentList = field(node, "arguments");
    const args = [];
    const kwargs = [];
    if (argumentList !== null) {
        for (const child of argumentList.namedChildren) {
            if (child.type === "keyword_argument") {
                const name = field(child, "name");
                const value = field(child, "value");
                if (name !== null && value !== null)
                    kwargs.push({ name: name.text, value });
            }
            else {
                args.push(child);
            }
        }
    }
    const info = {
        node,
        calleeText: callee !== null ? callee.text : "",
        builtinName: null,
        attrName: null,
        objectNode: null,
        rootName: null,
        args,
        kwargs,
    };
    if (callee !== null && callee.type === "identifier") {
        info.builtinName = callee.text;
    }
    else if (callee !== null && callee.type === "attribute") {
        const attribute = field(callee, "attribute");
        info.attrName = attribute !== null ? attribute.text : null;
        info.objectNode = field(callee, "object");
        info.rootName = attributeRoot(callee);
    }
    return info;
}
function operatorText(node) {
    const operator = node.children.find((child) => !child.isNamed);
    return operator !== undefined ? operator.text : "";
}
function collectContext(name, fn, params, doc) {
    const ctx = {
        name,
        params,
        paramNames: new Set(params.map((param) => param.name)),
        doc,
        docLower: doc.toLowerCase(),
        fn,
        calls: [],
        binaries: [],
        comparisons: [],
        subscripts: [],
        assignments: [],
        booleanOps: [],
        ifs: [],
        nodesByType: new Map(),
    };
    walkPython(fn, (node) => {
        const bucket = ctx.nodesByType.get(node.type);
        if (bucket !== undefined)
            bucket.push(node);
        else
            ctx.nodesByType.set(node.type, [node]);
        switch (node.type) {
            case "call":
                ctx.calls.push(parseCall(node));
                break;
            case "binary_operator": {
                const left = field(node, "left");
                const right = field(node, "right");
                if (left !== null && right !== null) {
                    ctx.binaries.push({ node, operator: operatorText(node), left, right });
                }
                break;
            }
            case "boolean_operator": {
                const left = field(node, "left");
                const right = field(node, "right");
                if (left !== null && right !== null) {
                    ctx.booleanOps.push({ node, operator: operatorText(node), left, right });
                }
                break;
            }
            case "comparison_operator": {
                const operators = [];
                for (const child of node.children) {
                    if (!child.isNamed)
                        operators.push(child.text);
                }
                ctx.comparisons.push({ node, operators, operands: node.namedChildren });
                break;
            }
            case "subscript": {
                const value = field(node, "value");
                const index = field(node, "subscript");
                if (value !== null && index !== null) {
                    ctx.subscripts.push({ node, value, index });
                }
                break;
            }
            case "assignment":
            case "augmented_assignment": {
                const left = field(node, "left");
                const right = field(node, "right");
                if (left !== null && right !== null) {
                    ctx.assignments.push({
                        node,
                        left,
                        right,
                        augmented: node.type === "augmented_assignment",
                    });
                }
                break;
            }
            case "if_statement":
            case "elif_clause":
                ctx.ifs.push(node);
                break;
            default:
                break;
        }
    });
    return ctx;
}
// ---------------------------------------------------------------------------
// Guard helpers
// ---------------------------------------------------------------------------
// Does an if before `position` guard the named value against zero
// (or emptiness), with a return in its consequence? The condition
// spellings are the ones a guard is written in: `x == 0`, `0 == x`,
// `not x`, `len(x) == 0`, `not len(x)`. Positions are the parse's
// own, shared by every construct collected from the same source.
function hasZeroGuardBefore(ctx, position, target) {
    const spellings = new Set([
        `${target}==0`,
        `0==${target}`,
        `not${target}`,
        `len(${target})==0`,
        `notlen(${target})`,
    ]);
    for (const ifNode of ctx.ifs) {
        if (ifNode.startIndex >= position)
            continue;
        const condition = field(ifNode, "condition");
        if (condition === null)
            continue;
        const normalised = condition.text.replace(/\s+/g, "");
        if (!spellings.has(normalised))
            continue;
        const consequence = field(ifNode, "consequence");
        if (consequence === null)
            continue;
        let hasReturn = false;
        walkPython(consequence, (node) => {
            if (node.type === "return_statement")
                hasReturn = true;
        });
        if (hasReturn)
            return true;
    }
    return false;
}
// The contract sentence the JavaScript division rule reads, in the
// spellings a Python docstring uses: a result promised for the
// zero case ("or default when b is zero").
function docPromisesZeroCase(docLower) {
    return /when[^.]*\b(?:is 0|is zero|equals 0|equals zero)\b/.test(docLower) ||
        /if[^.]*\b(?:is 0|is zero)\b/.test(docLower);
}
function splitCalls(ctx) {
    const out = [];
    for (const call of ctx.calls) {
        if (call.attrName !== "split" || call.args.length === 0)
            continue;
        const separator = stringValue(call.args[0]);
        if (separator === null)
            continue;
        let storedAs = null;
        for (const assignment of ctx.assignments) {
            if (assignment.right === call.node && assignment.left.type === "identifier") {
                storedAs = assignment.left.text;
            }
        }
        out.push({ call, separator, storedAs });
    }
    return out;
}
// Is this node the split call itself, or the variable it was
// stored into?
function isSplitResult(node, split) {
    if (node === null)
        return false;
    if (node === split.call.node)
        return true;
    return split.storedAs !== null && isIdentifier(node, split.storedAs);
}
const RULES = [
    {
        // Mirrors the JavaScript split-constructs family: the space
        // branches (a counted split, and a fixed part read and indexed)
        // and the dot branch (a fixed segment read as the extension).
        ruleId: "split-constructs",
        detect(ctx) {
            const out = [];
            for (const split of splitCalls(ctx)) {
                if (split.separator === " ") {
                    // Counted directly: len(text.split(" ")).
                    const parent = split.call.node.parent;
                    const grandparent = parent !== null ? parent.parent : null;
                    if (parent !== null && parent.type === "argument_list" &&
                        grandparent !== null && grandparent.type === "call" &&
                        isIdentifier(field(grandparent, "function"), "len")) {
                        const construct = 'len() of a .split(" ") result';
                        out.push({ inputClass: "empty-text", construct, assumption: "Assumes splitting any text on a space yields at least one word, so empty text still counts as a word", breakingInput: "Empty text" });
                        out.push({ inputClass: "repeated-spaces", construct, assumption: "Assumes words are separated by exactly one space, so a repeated space never creates an empty word that gets counted", breakingInput: "Text with two spaces in a row" });
                        out.push({ inputClass: "leading-trailing-spaces", construct, assumption: "Assumes text has no leading or trailing space, so no empty first or last word gets counted", breakingInput: "Text starting or ending with a space" });
                    }
                    // A fixed part read and itself indexed: parts[1][0].
                    const indexed = ctx.subscripts.some((outer) => outer.index.type === "integer" && intValue(outer.index) === 0 &&
                        outer.value.type === "subscript" &&
                        isSplitResult(field(outer.value, "value"), split) &&
                        (intValue(field(outer.value, "subscript")) ?? 0) >= 1);
                    if (indexed) {
                        const construct = 'a fixed part of a .split(" ") result read and indexed with no length check';
                        out.push({ inputClass: "missing-second-part", construct, assumption: "Assumes the text always has at least two space-separated parts, so reading the second part is always safe", breakingInput: "Text with fewer than two parts, such as a single word" });
                        out.push({ inputClass: "repeated-space-empty-part", construct, assumption: "Assumes no part is ever empty, so a repeated space never makes a part an empty string whose first character is missing", breakingInput: "Text with two spaces in a row" });
                    }
                }
                else if (split.separator === ".") {
                    const read = ctx.subscripts.some((subscript) => isSplitResult(subscript.value, split) && intValue(subscript.index) === 1);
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
        // Division by a length (the empty case) and, contract-driven,
        // division by a caller-supplied value the contract promises a
        // zero-case result for. Guard-aware in both branches.
        ruleId: "division",
        detect(ctx) {
            const out = [];
            for (const binary of ctx.binaries) {
                if (binary.operator !== "/")
                    continue;
                const right = binary.right;
                if (right.type === "call") {
                    const call = ctx.calls.find((candidate) => candidate.node === right);
                    if (call !== undefined && call.builtinName === "len" &&
                        call.args.length === 1 && call.args[0].type === "identifier") {
                        const root = call.args[0].text;
                        if (!hasZeroGuardBefore(ctx, binary.node.startIndex, root)) {
                            out.push({
                                inputClass: "empty-list",
                                construct: `division by len(${root})`,
                                assumption: `Assumes ${root} is never empty, so dividing by its length never divides by zero`,
                                breakingInput: "An empty list",
                            });
                        }
                    }
                    continue;
                }
                if (right.type === "identifier" && ctx.paramNames.has(right.text)) {
                    if (docPromisesZeroCase(ctx.docLower) &&
                        !hasZeroGuardBefore(ctx, binary.node.startIndex, right.text)) {
                        out.push({
                            inputClass: "zero-divisor",
                            construct: `division by the parameter ${right.text}`,
                            assumption: `Assumes ${right.text} is never zero, so the division always produces the value the contract describes`,
                            breakingInput: `A call with ${right.text} equal to zero`,
                        });
                    }
                }
            }
            return out;
        },
    },
    {
        ruleId: "leap-year-modulo-four-only",
        detect(ctx) {
            const isMod = (node, divisor) => node.type === "binary_operator" && operatorText(node) === "%" &&
                intValue(field(node, "right")) === divisor;
            const modFourEqualsZero = ctx.comparisons.some((comparison) => comparison.operators.length === 1 && comparison.operators[0] === "==" &&
                comparison.operands.length === 2 &&
                ((isMod(comparison.operands[0], 4) && intValue(comparison.operands[1]) === 0) ||
                    (isMod(comparison.operands[1], 4) && intValue(comparison.operands[0]) === 0)));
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
        // Python's own family: the built-in round() rounds halves to
        // the even neighbour, so a contract that promises halves round
        // up is not what the construct does.
        ruleId: "builtin-round-half",
        detect(ctx) {
            const call = ctx.calls.find((candidate) => candidate.builtinName === "round" && candidate.args.length === 1 &&
                candidate.kwargs.length === 0);
            if (call === undefined)
                return [];
            if (!/halves rounding up|rounds? half up|half rounds up/.test(ctx.docLower))
                return [];
            return [
                { inputClass: "bankers-rounding", construct: "round(value) with no second argument", assumption: "Assumes the built-in round takes a halfway value up, so a value exactly on the half rounds the way the contract describes", breakingInput: "A halfway value whose lower neighbour is even, such as 2.5" },
            ];
        },
    },
    {
        // Python's own family: an age read as the difference of the
        // two years alone, with no month and day comparison.
        ruleId: "year-difference-age",
        detect(ctx) {
            if (!/\bage\b/.test(ctx.docLower))
                return [];
            const isYearRead = (node) => {
                if (node.type !== "attribute")
                    return false;
                const attribute = field(node, "attribute");
                return attribute !== null && attribute.text === "year";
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
        // Mirrors the JavaScript deep-dereference family, in the
        // subscript spelling: record["address"]["city"] read off a
        // caller-supplied record with no guard on the inner key.
        ruleId: "deep-subscript-without-guard",
        detect(ctx) {
            const hasTry = (ctx.nodesByType.get("try_statement") ?? []).length > 0;
            if (hasTry)
                return [];
            const hasGet = ctx.calls.some((call) => call.attrName === "get");
            if (hasGet)
                return [];
            for (const subscript of ctx.subscripts) {
                // Walk the chain down to its root, collecting the indices.
                const indices = [];
                let root = subscript.node;
                while (root.type === "subscript") {
                    const index = field(root, "subscript");
                    const value = field(root, "value");
                    if (index === null || value === null)
                        break;
                    indices.unshift(index);
                    root = value;
                }
                if (indices.length < 2)
                    continue;
                if (!isIdentifier(root) || !ctx.paramNames.has(root.text))
                    continue;
                if (!indices.every((index) => stringValue(index) !== null))
                    continue;
                const chainText = subscript.node.text;
                return [
                    { inputClass: "missing-address", construct: chainText, assumption: `Assumes every key along ${chainText} is always present, so reading it never meets a missing key`, breakingInput: `A record where an inner key of ${chainText} is missing` },
                ];
            }
            return [];
        },
    },
    {
        // A dictionary keyed by str(value): two values of different
        // types that spell the same collide into one entry, against a
        // contract that keeps them distinct.
        ruleId: "string-key-dedupe",
        detect(ctx) {
            if (!/different types are distinct|distinct types/.test(ctx.docLower))
                return [];
            const found = ctx.assignments.some((assignment) => assignment.left.type === "subscript" &&
                (() => {
                    const index = field(assignment.left, "subscript");
                    return index !== null && index.type === "call" &&
                        isIdentifier(field(index, "function"), "str");
                })());
            if (!found)
                return [];
            return [
                { inputClass: "type-coercion", construct: "a dictionary keyed by str(value)", assumption: "Assumes two values that spell the same are the same value, so keying by the string form never merges values of different types", breakingInput: "The number 1 and the string \"1\" in the same list" },
            ];
        },
    },
    {
        ruleId: "middle-index-without-sort",
        detect(ctx) {
            const hasSort = ctx.calls.some((call) => call.attrName === "sort" || call.builtinName === "sorted");
            if (hasSort)
                return [];
            // The middle index, spelled directly or through a variable:
            // numbers[len(numbers) // 2], or mid = len(numbers) // 2 then
            // numbers[mid].
            const isMiddleOf = (index, param) => {
                const isLenHalf = (node) => node.type === "binary_operator" && operatorText(node) === "//" &&
                    intValue(field(node, "right")) === 2 &&
                    (() => {
                        const left = field(node, "left");
                        return left !== null && left.type === "call" &&
                            isIdentifier(field(left, "function"), "len") &&
                            (field(left, "arguments")?.namedChildren[0]?.text === param);
                    })();
                if (isLenHalf(index))
                    return true;
                if (index.type === "identifier") {
                    return ctx.assignments.some((assignment) => isIdentifier(assignment.left, index.text) && isLenHalf(assignment.right));
                }
                return false;
            };
            const found = ctx.subscripts.some((subscript) => subscript.value.type === "identifier" &&
                ctx.paramNames.has(subscript.value.text) &&
                isMiddleOf(subscript.index, subscript.value.text));
            if (!found)
                return [];
            const construct = "the element at len(...) // 2 returned with no sort";
            return [
                { inputClass: "unsorted-input", construct, assumption: "Assumes the list arrives already sorted, so the middle element is the median", breakingInput: "An unsorted list, such as [3, 1, 2]" },
                { inputClass: "even-length", construct, assumption: "Assumes the list always has odd length, so there is always a single middle element", breakingInput: "A list with even length, such as [1, 2, 3, 4]" },
            ];
        },
    },
    {
        // Contract-driven in Python (see the header): a mutating
        // method called on a caller-supplied value the contract
        // promises to leave unchanged.
        ruleId: "mutates-input",
        detect(ctx) {
            if (!/left unchanged/.test(ctx.docLower))
                return [];
            const mutators = new Set([
                "sort", "append", "extend", "insert", "remove", "pop",
                "clear", "update", "reverse", "add", "discard",
            ]);
            for (const param of ctx.params) {
                const call = ctx.calls.find((candidate) => candidate.rootName === param.name &&
                    candidate.attrName !== null && mutators.has(candidate.attrName));
                if (call !== undefined) {
                    return [
                        { inputClass: "mutates-input", construct: `${param.name}.${call.attrName}(...) called on the caller's value`, assumption: `Assumes calling ${call.attrName} on the input leaves the caller's value as it was, so the operation works on a copy`, breakingInput: "Any value the caller still needs in its original order or contents afterwards" },
                    ];
                }
            }
            return [];
        },
    },
    {
        // Python's own family: a list, dictionary or set written as a
        // parameter default is built once and shared by every call
        // that does not pass the argument.
        ruleId: "mutable-default-argument",
        detect(ctx) {
            const found = ctx.params.some((param) => {
                const fallback = param.defaultNode;
                if (fallback === null)
                    return false;
                if (fallback.type === "list" || fallback.type === "dictionary" || fallback.type === "set") {
                    return true;
                }
                return fallback.type === "call" &&
                    isIdentifier(field(fallback, "function")) &&
                    ["list", "dict", "set"].includes(field(fallback, "function").text);
            });
            if (!found)
                return [];
            return [
                { inputClass: "mutable-default-argument", construct: "a mutable value written as a parameter default", assumption: "Assumes each call that omits the argument gets a fresh default, so changes made by one call are never seen by the next", breakingInput: "Two calls in a row that both omit the argument" },
            ];
        },
    },
    {
        // Python's own family: copy.copy (or a .copy() method) copies
        // one level, against a contract that promises a deep copy.
        ruleId: "shallow-copy",
        detect(ctx) {
            if (!/deep copy/.test(ctx.docLower))
                return [];
            const found = ctx.calls.some((call) => (call.rootName === "copy" && call.attrName === "copy") ||
                (call.attrName === "copy" && call.objectNode !== null &&
                    call.objectNode.type === "identifier" && ctx.paramNames.has(call.objectNode.text)));
            if (!found)
                return [];
            return [
                { inputClass: "shallow-copy", construct: "copy.copy(...) returned as the copy", assumption: "Assumes copying the outer value copies the values inside it too, so the copy shares nothing with the original", breakingInput: "A value with a nested dictionary or list that is changed through the copy" },
            ];
        },
    },
    {
        // Python's own family: a date formatted by interpolating the
        // raw year, month and day numbers, against a contract whose
        // format zero-pads them.
        ruleId: "date-format-padding",
        detect(ctx) {
            if (!/yyyy-mm-dd|\d{4}-0\d-0\d/.test(ctx.docLower))
                return [];
            const strings = ctx.nodesByType.get("string") ?? [];
            for (const stringNode of strings) {
                for (const child of stringNode.namedChildren) {
                    if (child.type !== "interpolation")
                        continue;
                    const expression = child.namedChildren.find((part) => part.type !== "format_specifier");
                    if (expression === undefined || expression.type !== "attribute")
                        continue;
                    const attribute = field(expression, "attribute");
                    if (attribute === null || (attribute.text !== "month" && attribute.text !== "day"))
                        continue;
                    const specifier = child.namedChildren.find((part) => part.type === "format_specifier");
                    if (specifier !== undefined && /0\d/.test(specifier.text))
                        continue;
                    return [
                        { inputClass: "missing-zero-padding", construct: "a date built by interpolating the raw month and day numbers", assumption: "Assumes the month and day numbers always take two digits, so interpolating them raw gives the padded format the contract describes", breakingInput: "A date in a single-digit month or on a single-digit day, such as 5 January" },
                    ];
                }
            }
            return [];
        },
    },
    {
        // Python's own family, the setMonth shape in replace()
        // spelling: month + 1 with no clamp and no December handling.
        ruleId: "month-add-without-clamp",
        detect(ctx) {
            const found = ctx.calls.some((call) => call.attrName === "replace" &&
                call.kwargs.some((kwarg) => kwarg.name === "month" && kwarg.value.type === "binary_operator" &&
                    operatorText(kwarg.value) === "+" &&
                    (intValue(field(kwarg.value, "right")) === 1 ||
                        intValue(field(kwarg.value, "left")) === 1)));
            if (!found)
                return [];
            const construct = ".replace(month=... + 1)";
            return [
                { inputClass: "month-end-no-clamp", construct, assumption: "Assumes every month has a day matching the current day of the month, so moving one month forward always lands on a valid date", breakingInput: "A date on the 31st, or the 30th or 29th when the next month is shorter" },
                { inputClass: "december-rollover", construct, assumption: "Assumes the month number can always grow by one, so December moves to a thirteenth month of the same year", breakingInput: "A date in December" },
            ];
        },
    },
    {
        // Python's own family: bool(text) is True for every non-empty
        // string, against a contract that parses "true" and "false".
        ruleId: "bool-of-string",
        detect(ctx) {
            if (!ctx.doc.includes('"true"') || !ctx.doc.includes('"false"'))
                return [];
            const found = ctx.calls.some((call) => call.builtinName === "bool" && call.args.length === 1 &&
                call.args[0].type === "identifier" && ctx.paramNames.has(call.args[0].text));
            if (!found)
                return [];
            return [
                { inputClass: "nonempty-string-is-true", construct: "bool(text) returned as the parsed value", assumption: "Assumes a string is true exactly when it says so, so converting the string itself reads its content", breakingInput: "The string \"false\", which is non-empty and so converts to True" },
            ];
        },
    },
    {
        ruleId: "title-case-shape",
        detect(ctx) {
            if (!/apostrophe/.test(ctx.docLower))
                return [];
            const found = ctx.calls.some((call) => call.attrName === "title");
            if (!found)
                return [];
            return [
                { inputClass: "apostrophe-word-split", construct: ".title() called on the text", assumption: "Assumes a capital letter belongs after every non-letter, so an apostrophe inside a word starts a new word there", breakingInput: "Text with an apostrophe inside a word, such as \"they're\"" },
            ];
        },
    },
    {
        // sorted(...)[-2] read as the second largest, with duplicates
        // still in the list the contract says are distinct.
        ruleId: "sorted-index-without-dedupe",
        detect(ctx) {
            if (!/distinct/.test(ctx.docLower))
                return [];
            if (ctx.calls.some((call) => call.builtinName === "set"))
                return [];
            const found = ctx.subscripts.some((subscript) => subscript.value.type === "call" &&
                isIdentifier(field(subscript.value, "function"), "sorted") &&
                intValue(subscript.index) === -2);
            if (!found)
                return [];
            return [
                { inputClass: "duplicate-maximum", construct: "sorted(...)[-2] returned as the second largest", assumption: "Assumes the largest value appears only once, so the element before the end of the sorted list is the second largest distinct value", breakingInput: "A list whose largest value appears twice, such as [1, 5, 5]" },
            ];
        },
    },
    {
        // The boundary family: the contract states an inclusive bound
        // ("80 or more", "at least 8") and the comparison excludes it.
        ruleId: "boundary-comparison",
        detect(ctx) {
            const out = [];
            const orMore = new Set();
            for (const match of ctx.docLower.matchAll(/(\d+) or more/g)) {
                orMore.add(Number.parseInt(match[1], 10));
            }
            if (orMore.size > 0) {
                const exclusive = ctx.comparisons.some((comparison) => {
                    if (comparison.operators.length !== 1 || comparison.operators[0] !== ">")
                        return false;
                    const [left, right] = comparison.operands;
                    if (left === undefined || right === undefined)
                        return false;
                    const bound = intValue(right) ?? intValue(left);
                    const other = intValue(right) !== null ? left : right;
                    return bound !== null && orMore.has(bound) &&
                        other.type === "identifier" && ctx.paramNames.has(other.text);
                });
                if (exclusive) {
                    out.push({ inputClass: "grade-boundary-exclusive", construct: "a threshold compared with > where the contract states the threshold itself is included", assumption: "Assumes a score exactly on a stated threshold belongs below it, so comparing with > matches a contract that says the threshold itself earns the grade", breakingInput: "A score exactly on a stated threshold, such as exactly 80" });
                }
            }
            const atLeast = /\bat least (\d+)\b/.exec(ctx.docLower);
            if (atLeast !== null) {
                const bound = Number.parseInt(atLeast[1], 10);
                const exclusive = ctx.comparisons.some((comparison) => {
                    if (comparison.operators.length !== 1 || comparison.operators[0] !== ">")
                        return false;
                    const [left, right] = comparison.operands;
                    if (left === undefined || right === undefined)
                        return false;
                    const lengthSide = left.type === "call" ? left : right.type === "call" ? right : null;
                    const numberSide = lengthSide === left ? right : left;
                    return lengthSide !== null &&
                        isIdentifier(field(lengthSide, "function"), "len") &&
                        intValue(numberSide) === bound;
                });
                if (exclusive) {
                    out.push({ inputClass: "minimum-length-off-by-one", construct: "len(...) compared with > against the stated minimum", assumption: "Assumes the stated minimum itself does not pass, so a length equal to the minimum is rejected", breakingInput: `A value exactly ${bound} long, which the contract says is long enough` });
                }
            }
            return out;
        },
    },
    {
        // A percentage subtracted as a flat amount: price - percent,
        // with the percent never scaled by the price.
        ruleId: "percent-subtracted-as-amount",
        detect(ctx) {
            if (!/percent/.test(ctx.docLower))
                return [];
            for (const binary of ctx.binaries) {
                if (binary.operator !== "-")
                    continue;
                if (!isIdentifier(binary.right) || !/percent/.test(binary.right.text))
                    continue;
                if (!ctx.paramNames.has(binary.right.text))
                    continue;
                const scaled = ctx.binaries.some((candidate) => (candidate.operator === "*" || candidate.operator === "/") &&
                    (isIdentifier(candidate.left, binary.right.text) ||
                        isIdentifier(candidate.right, binary.right.text)));
                if (scaled)
                    continue;
                return [
                    { inputClass: "percent-subtracted-as-amount", construct: `${binary.left.text} - ${binary.right.text}`, assumption: "Assumes the percentage is an amount of money, so subtracting it takes that percentage off the price", breakingInput: "A price of 200 with 10 percent off, which should give 180" },
                ];
            }
            return [];
        },
    },
    {
        ruleId: "unrounded-sum",
        detect(ctx) {
            if (!/rounded to/.test(ctx.docLower))
                return [];
            if (ctx.calls.some((call) => call.builtinName === "round"))
                return [];
            const sums = ctx.calls.some((call) => call.builtinName === "sum") ||
                ctx.assignments.some((assignment) => assignment.augmented);
            if (!sums)
                return [];
            return [
                { inputClass: "floating-point-money-total", construct: "values summed and returned with no rounding step", assumption: "Assumes summing decimal values and returning the total gives the rounded total the contract describes, with no rounding step needed", breakingInput: "Prices whose binary float sum carries a representation error, such as 0.1 and 0.2 style values" },
            ];
        },
    },
    {
        // The flat-without-depth family in comprehension spelling:
        // two for clauses consume exactly one level of nesting,
        // against a contract that promises any depth.
        ruleId: "flat-without-depth",
        detect(ctx) {
            if (!/any depth|however deep/.test(ctx.docLower))
                return [];
            const comprehensions = ctx.nodesByType.get("list_comprehension") ?? [];
            const found = comprehensions.some((comprehension) => comprehension.namedChildren.filter((child) => child.type === "for_in_clause").length >= 2);
            if (!found)
                return [];
            return [
                { inputClass: "flattens-one-level-only", construct: "a comprehension with two for clauses returned as the flattened list", assumption: "Assumes nesting never goes more than one level deep, so consuming one level flattens everything", breakingInput: "A list nested two or more levels deep" },
            ];
        },
    },
    {
        ruleId: "or-fallback-on-stored-value",
        detect(ctx) {
            for (const binary of ctx.booleanOps) {
                if (binary.operator !== "or")
                    continue;
                if (binary.left.type !== "call")
                    continue;
                const call = ctx.calls.find((candidate) => candidate.node === binary.left);
                if (call === undefined || call.attrName !== "get")
                    continue;
                if (call.rootName === null || !ctx.paramNames.has(call.rootName))
                    continue;
                if (!isIdentifier(binary.right) || !ctx.paramNames.has(binary.right.text))
                    continue;
                return [
                    { inputClass: "falsy-stored-value", construct: `${call.calleeText}(...) or a fallback`, assumption: "Assumes a stored value is never falsy, so or only ever falls back when the key is absent", breakingInput: "A stored value of 0, false or \"\"" },
                ];
            }
            return [];
        },
    },
    {
        ruleId: "paging-slice-offset",
        detect(ctx) {
            if (!/numbered from 1|1-based|one-based/.test(ctx.docLower))
                return [];
            const adjusted = ctx.binaries.some((binary) => binary.operator === "-" && intValue(binary.right) === 1 &&
                ((binary.left.type === "identifier" && /page/.test(binary.left.text)) ||
                    (binary.left.type === "binary_operator")));
            if (adjusted)
                return [];
            const isPageProduct = (node) => node.type === "binary_operator" && operatorText(node) === "*" &&
                [field(node, "left"), field(node, "right")].some((side) => side !== null && side.type === "identifier" && /page/.test(side.text));
            const found = ctx.subscripts.some((subscript) => {
                if (subscript.index.type !== "slice")
                    return false;
                const lower = sliceParts(subscript.index).lower;
                if (lower === null)
                    return false;
                if (isPageProduct(lower))
                    return true;
                if (lower.type === "identifier") {
                    return ctx.assignments.some((assignment) => isIdentifier(assignment.left, lower.text) && isPageProduct(assignment.right));
                }
                return false;
            });
            if (!found)
                return [];
            return [
                { inputClass: "page-off-by-one", construct: "a page-sized slice starting at page * per_page", assumption: "Assumes the page number counts from zero, so multiplying it by the page size gives the first item of the page the contract numbers from one", breakingInput: "The first page, which should start at the first item" },
            ];
        },
    },
    {
        // Python's own family: zip stops at the shorter list, against
        // a contract that promises every element paired, with the
        // missing partner filled in.
        ruleId: "zip-truncation",
        detect(ctx) {
            if (!/every element is paired|missing partner is none|missing partner is filled/.test(ctx.docLower))
                return [];
            if (ctx.calls.some((call) => call.calleeText.includes("zip_longest")))
                return [];
            const found = ctx.calls.some((call) => call.builtinName === "zip" && call.args.length === 2);
            if (!found)
                return [];
            return [
                { inputClass: "unequal-length-truncation", construct: "zip(...) over two lists", assumption: "Assumes the two lists are always the same length, so pairing them element by element pairs every element", breakingInput: "Two lists of different lengths, where the longer one's extra elements are dropped" },
            ];
        },
    },
    {
        // A membership test against the lowercase vowels only, against
        // a contract that counts vowels in any letter case.
        ruleId: "case-sensitive-membership",
        detect(ctx) {
            if (!/any letter case|any case/.test(ctx.docLower))
                return [];
            if (ctx.calls.some((call) => call.attrName === "lower" || call.attrName === "casefold" || call.attrName === "upper")) {
                return [];
            }
            const found = ctx.comparisons.some((comparison) => comparison.operators.includes("in") &&
                comparison.operands.some((operand) => stringValue(operand) === "aeiou"));
            if (!found)
                return [];
            return [
                { inputClass: "uppercase-vowels-missed", construct: "a membership test against \"aeiou\"", assumption: "Assumes vowels only ever appear in lowercase, so testing against the lowercase set counts them all", breakingInput: "Text with an uppercase vowel, such as \"Apple\"" },
            ];
        },
    },
    {
        ruleId: "palindrome-without-normalisation",
        detect(ctx) {
            const isReversed = (node, param) => {
                if (node.type !== "subscript")
                    return false;
                const value = field(node, "value");
                const index = field(node, "subscript");
                if (!isIdentifier(value, param) || index === null || index.type !== "slice")
                    return false;
                return intValue(sliceParts(index).step) === -1;
            };
            let param = null;
            for (const comparison of ctx.comparisons) {
                if (comparison.operators.length !== 1 || comparison.operators[0] !== "==")
                    continue;
                const [left, right] = comparison.operands;
                if (left === undefined || right === undefined)
                    continue;
                if (left.type === "identifier" && isReversed(right, left.text))
                    param = left.text;
                else if (right.type === "identifier" && isReversed(left, right.text))
                    param = right.text;
                if (param !== null)
                    break;
            }
            if (param === null)
                return [];
            const out = [];
            const construct = "a value compared with its own reverse, with no normalisation step";
            const foldsCase = ctx.calls.some((call) => call.attrName === "lower" || call.attrName === "casefold" || call.attrName === "upper");
            if (/case/.test(ctx.docLower) && !foldsCase) {
                out.push({ inputClass: "case-not-normalised", construct, assumption: "Assumes the text is already in one letter case, so comparing it with its reverse judges the letters as written", breakingInput: "Text in mixed case that reads the same ignoring case, such as \"Racecar\"" });
            }
            const stripsSpaces = ctx.calls.some((call) => (call.attrName === "replace" && stringValue(call.args[0]) === " ") ||
                (call.attrName === "split" && call.args.length === 0));
            if (/spaces are ignored|ignoring spaces|spaces ignored/.test(ctx.docLower) && !stripsSpaces) {
                out.push({ inputClass: "spaces-not-ignored", construct, assumption: "Assumes the text holds no spaces, so comparing it with its reverse judges the spaces as written", breakingInput: "Text with spaces that reads the same ignoring them, such as \"nurses run\"" });
            }
            return out;
        },
    },
    {
        // Three names unpacked from a split result: the count of
        // parts is fixed by the unpacking, against a contract that
        // also accepts fewer parts.
        ruleId: "fixed-part-unpack",
        detect(ctx) {
            if (!/mm:ss|two-part|two part/.test(ctx.docLower))
                return [];
            const found = ctx.assignments.some((assignment) => {
                if (assignment.left.type !== "pattern_list")
                    return false;
                if (assignment.left.namedChildren.filter((child) => child.type === "identifier").length !== 3) {
                    return false;
                }
                let splitsOnColon = false;
                walkPython(assignment.right, (node) => {
                    if (node.type !== "call")
                        return;
                    const call = parseCall(node);
                    if (call.attrName === "split" && stringValue(call.args[0]) === ":") {
                        splitsOnColon = true;
                    }
                });
                return splitsOnColon;
            });
            if (!found)
                return [];
            return [
                { inputClass: "two-part-duration", construct: "three names unpacked from a split on \":\"", assumption: "Assumes the text always has three colon-separated parts, so unpacking three names always has three values to give", breakingInput: "A two-part duration such as \"02:30\", which the contract also accepts" },
            ];
        },
    },
];
// ---------------------------------------------------------------------------
// Function reading: shape, docstring, parameters
// ---------------------------------------------------------------------------
// The function node a single-function source holds, found the way
// the Python screen finds it (src/runner/purity-python.js reads
// the same shapes): a def, the def inside a decorated definition,
// a bound lambda, or a bare lambda. Null when the source holds no
// liftable function.
function findFunctionNode(root) {
    for (const statement of root.namedChildren) {
        if (statement.type === "function_definition")
            return statement;
        if (statement.type === "decorated_definition") {
            const inner = statement.namedChildren.find((child) => child.type === "function_definition");
            if (inner !== undefined)
                return inner;
        }
        if (statement.type === "expression_statement") {
            const inner = statement.namedChildren[0];
            if (inner === undefined)
                continue;
            if (inner.type === "lambda")
                return inner;
            if (inner.type === "assignment") {
                const right = field(inner, "right");
                if (right !== null && right.type === "lambda")
                    return right;
            }
        }
    }
    return null;
}
// The docstring that opens a def's body: a string literal standing
// as the body's first statement. Its content is the joined string
// contents, the contract text the contract-driven rules read.
// Lambdas and string-free bodies have no docstring.
function docstringOf(fn) {
    if (fn.type !== "function_definition")
        return "";
    const body = field(fn, "body");
    if (body === null)
        return "";
    const first = body.namedChildren[0];
    if (first === undefined || first.type !== "expression_statement")
        return "";
    const stringNode = first.namedChildren[0];
    if (stringNode === undefined || stringNode.type !== "string")
        return "";
    if (stringNode.namedChildren.some((child) => child.type === "interpolation"))
        return "";
    return stringNode.namedChildren
        .filter((child) => child.type === "string_content")
        .map((child) => child.text)
        .join("");
}
// The parameters a function binds, with the default each one
// carries (the node, so the mutable-default rule can judge its
// shape). Names come from the screen's reader of the same node;
// defaults are read here because the screen does not need them.
function paramsOf(fn) {
    const parameters = field(fn, "parameters");
    if (parameters === null)
        return [];
    const names = parameterNames(parameters);
    const defaults = new Map();
    for (const child of parameters.namedChildren) {
        if (child.type !== "default_parameter" && child.type !== "typed_default_parameter")
            continue;
        const nameNode = field(child, "name") ?? child.namedChildren[0];
        const valueNode = field(child, "value") ??
            child.namedChildren[child.namedChildren.length - 1];
        if (nameNode !== undefined && nameNode !== null && valueNode !== undefined && valueNode !== null) {
            defaults.set(nameNode.text, valueNode);
        }
    }
    return names.map((name) => ({
        name,
        defaultNode: defaults.get(name) ?? null,
    }));
}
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
// Extract the assumptions of one Python function. The source
// shapes match the Python screen's: a def, a decorated def, a
// name bound to a lambda, or a bare lambda.
export function extractPythonAssumptions(source) {
    const screen = checkPythonPurity(source);
    if (!screen.ok)
        return cantTest(null, screen);
    // Parse-error policy, shared with JavaScript: a function whose
    // parse subtree contains an ERROR node is turned away, never
    // extracted from.
    if (functionParseErrorPython(source) !== null) {
        return cantTest(screen.name, { code: "parse-error", reason: PARSE_ERROR_REASON });
    }
    const tree = parsePython(source);
    const fn = findFunctionNode(tree.rootNode);
    if (fn === null) {
        return cantTest(screen.name, {
            code: "unsupported-shape",
            reason: "BlindMerge could not lift this function out to test it on its own yet.",
        });
    }
    const ctx = collectContext(screen.name, fn, paramsOf(fn), docstringOf(fn));
    return {
        functionName: ctx.name,
        testable: true,
        status: "assumptions listed",
        rejectionCode: null,
        rejectionReason: null,
        assumptions: runRules(ctx),
    };
}
// Extract every top-level def in a module source, in source
// order. Each def is extracted from its own source slice, so a
// module is read function by function exactly as a caller handing
// over one function at a time would be. Methods and nested defs
// are not top-level entries; discovery reports them in their own
// terms.
export function extractAllPython(source) {
    if (typeof source !== "string" || source.trim() === "")
        return [];
    const tree = parsePython(source);
    const results = [];
    for (const statement of tree.rootNode.namedChildren) {
        if (statement.type === "function_definition" || statement.type === "decorated_definition") {
            results.push(extractPythonAssumptions(statement.text));
        }
    }
    return results;
}
