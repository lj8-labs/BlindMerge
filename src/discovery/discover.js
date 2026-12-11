// Codebase function discovery for BlindMerge.
//
// Implements §3 of the v1 acceptance criteria:
//
//   - The walk visits files in lexicographic path order and functions
//     within a file in source order (D1), so the same tree at the same
//     commit always yields the same discovery list in the same order.
//   - In-scope files are .js / .mjs / .cjs (D2). Excluded paths are
//     skipped and counted under a named reason category (D3).
//   - A discovered function is a named function: a declaration, a
//     function/arrow expression bound to a name (variable, object
//     property, class method or export) (D4). Anonymous inline
//     callbacks are not standalone functions; they are counted once
//     per file under "anonymous — not a named function".
//   - Eligibility is the extractor's classification (D5): a function
//     is eligible exactly when the deterministic extractor
//     can extract assumptions from it. Discovery adds no second
//     definition of purity of its own, with two documented extensions
//     the extractor cannot see from a single function's source alone,
//     because they depend on the module around the function:
//       (a) reading or mutating module-level mutable state, and
//       (b) mutating one of the function's own input arguments.
//     Both are stated as plain-language reasons on the entry, the
//     same way the corpus ground truth states them. Where a specific
//     construct has a more specific plain-language reason than the
//     screen's general one (browser storage, filesystem access via
//     require('fs'), a no-argument Date read), that wording is used
//     for the same classification the screen would reach.
//   - Every ineligible function is recorded with its name, file path
//     and a plain-language reason (D6). No ineligible function is
//     executed and no assumption list is generated for it here.
//
// Internal-helper policy (stated, per the scan corpus ground truth):
// a named function that is not exported anywhere is still discovered,
// marked exported: false, and classified like any other function —
// included, never silently missed. The scan decides which surface a
// scan runs; discovery reports both.
//
// Everything here is deterministic rules over source text. No model
// call, no randomness, no clock read in the decision path.
import { extractAssumptions } from "../extractor/extract.js";
import { buildCodeView, braceDepths, matchBrace, matchParen } from "./codeview.js";
import { functionParseError, parseJavaScript, PARSE_ERROR_REASON } from "../parser/parse.js";
export const IN_SCOPE_EXTENSIONS = [".js", ".mjs", ".cjs"];
export const MAX_FILES_WALKED = 1000;
// ---------------------------------------------------------------------------
// Walk classification (D2/D3)
// ---------------------------------------------------------------------------
export function classifyPath(path) {
    const p = path.split("\\").join("/");
    const segments = p.split("/");
    const base = segments[segments.length - 1];
    if (segments.includes("node_modules"))
        return { inScope: false, category: "dependency code" };
    if (segments.includes(".git") || segments.includes(".hg") || segments.includes(".svn")) {
        return { inScope: false, category: "not source" };
    }
    if (segments.some((s) => s === "dist" || s === "build" || s === "vendor")) {
        return { inScope: false, category: "generated/vendored" };
    }
    if (/\.min\.js$/i.test(base))
        return { inScope: false, category: "minified" };
    if (/\.test\.(?:js|mjs|cjs)$/i.test(base) || /\.spec\.(?:js|mjs|cjs)$/i.test(base) ||
        segments.includes("__tests__")) {
        return { inScope: false, category: "test file (out of v1 scan scope)" };
    }
    if (!IN_SCOPE_EXTENSIONS.some((ext) => base.toLowerCase().endsWith(ext))) {
        return { inScope: false, category: "not JavaScript" };
    }
    return { inScope: true, category: null };
}
// ---------------------------------------------------------------------------
// Per-file discovery
// ---------------------------------------------------------------------------
const IDENT = "[A-Za-z_$][\\w$]*";
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
// Names exported by a module, read from the code view: CommonJS
// (module.exports = { ... }, module.exports = name, exports.name =)
// and ES modules (export { ... }, export <declaration>).
function exportedNames(view) {
    const names = new Set();
    let m;
    const objectExports = new RegExp(`\\bmodule\\s*\\.\\s*exports\\s*=\\s*\\{([^}]*)\\}`, "g");
    while ((m = objectExports.exec(view)) !== null) {
        for (const part of m[1].split(",")) {
            const entry = part.trim().match(new RegExp(`^(${IDENT})`));
            if (entry)
                names.add(entry[1]);
        }
    }
    const singleExport = new RegExp(`\\bmodule\\s*\\.\\s*exports\\s*=\\s*(${IDENT})\\s*[;\\n]`, "g");
    while ((m = singleExport.exec(view)) !== null)
        names.add(m[1]);
    const dotExports = new RegExp(`\\bexports\\s*\\.\\s*(${IDENT})\\s*=`, "g");
    while ((m = dotExports.exec(view)) !== null)
        names.add(m[1]);
    const bracketExports = new RegExp(`\\bmodule\\s*\\.\\s*exports\\s*\\.\\s*(${IDENT})\\s*=`, "g");
    while ((m = bracketExports.exec(view)) !== null)
        names.add(m[1]);
    const esmList = new RegExp(`\\bexport\\s*\\{([^}]*)\\}`, "g");
    while ((m = esmList.exec(view)) !== null) {
        for (const part of m[1].split(",")) {
            const bits = part.trim().split(/\s+as\s+/);
            const local = bits[0].trim().match(new RegExp(`^(${IDENT})$`));
            if (local)
                names.add(local[1]);
        }
    }
    return names;
}
// Top-level module bindings that are not functions: name ->
// { kind, mutableBinding, objectLike, imported }. Used only for the
// module-state eligibility extension documented in the header.
function moduleBindings(view, depths, functionRanges) {
    const bindings = new Map();
    const pattern = new RegExp(`(?:^|\\n)\\s*(const|let|var)\\s+(${IDENT})\\s*=\\s*`, "g");
    let m;
    while ((m = pattern.exec(view)) !== null) {
        const start = m.index + m[0].indexOf(m[1]);
        if (depths[start] !== 0)
            continue;
        if (functionRanges.some((r) => start >= r.start && start < r.end))
            continue;
        const name = m[2];
        if (bindings.has(name))
            continue;
        const rest = view.slice(m.index + m[0].length, m.index + m[0].length + 40);
        const frozen = /^\s*Object\s*\.\s*freeze\s*\(/.test(rest);
        // Object.freeze is shallow: a frozen literal holding nested
        // object/array literals is NOT fully immutable, because the
        // nested values stay unfrozen and reachable. frozenDeep is true
        // only when the frozen literal's contents are flat (no nested
        // object/array literal inside the outer brackets).
        let frozenDeep = false;
        if (frozen) {
            const valueStart = m.index + m[0].length;
            const openIdx = view.slice(valueStart).search(/[{[]/) + valueStart;
            if (openIdx >= valueStart) {
                const openCh = view[openIdx];
                let depth = 0;
                let closeIdx = -1;
                for (let k = openIdx; k < view.length; k += 1) {
                    if (view[k] === openCh)
                        depth += 1;
                    else if (view[k] === (openCh === "{" ? "}" : "]")) {
                        depth -= 1;
                        if (depth === 0) {
                            closeIdx = k;
                            break;
                        }
                    }
                }
                const inner = closeIdx === -1 ? "" : view.slice(openIdx + 1, closeIdx);
                frozenDeep = !/[{[]/.test(inner);
            }
        }
        // A pure alias binding (const c = cache, optionally of a member
        // path) names the same value as its root binding.
        const aliasMatch = rest.match(new RegExp(`^\\s*(${IDENT})\\b`));
        const aliasTail = aliasMatch ? rest.slice(aliasMatch[0].length) : "";
        const aliasOf = aliasMatch && /^\s*(?:[.;,)\n]|$|\.|\[)/.test(aliasTail) &&
            !/^\s*(?:\(|\+|-|\*|\/|%|&|\||\^|&&|\|\||\?)/.test(aliasTail)
            ? aliasMatch[1] : null;
        bindings.set(name, {
            kind: m[1],
            mutableBinding: m[1] === "let" || m[1] === "var",
            objectLike: /^\s*(?:\{|\[|new\s+(?:Map|Set|WeakMap|WeakSet)\b|Object\s*\.\s*freeze\s*\(\s*(?:\{|\[))/.test(rest),
            frozen,
            frozenDeep,
            imported: /^\s*require\s*\(/.test(rest),
            exportedByRef: false,
            aliasOf: aliasOf && aliasOf !== name ? aliasOf : null,
            valueStart: m.index + m[0].length,
            moduleAliases: new Set(),
        });
    }
    // An alias of an object-like binding is itself object-like, and
    // every binding records the module-level aliases that resolve to
    // it (transitively), so screens can follow alias routes.
    for (const binding of bindings.values()) {
        if (binding.aliasOf && !bindings.has(binding.aliasOf))
            binding.aliasOf = null;
    }
    for (const [name, binding] of bindings) {
        const seen = new Set();
        let root = binding.aliasOf;
        while (root && bindings.has(root) && !seen.has(root)) {
            seen.add(root);
            if (bindings.get(root).objectLike)
                binding.objectLike = true;
            root = bindings.get(root).aliasOf;
        }
        binding.aliasRoot = seen.size > 0 ? [...seen].pop() : null;
    }
    for (const [name, binding] of bindings) {
        const seen = new Set();
        let root = binding.aliasOf;
        while (root && !seen.has(root)) {
            seen.add(root);
            const target = bindings.get(root);
            if (target)
                target.moduleAliases.add(name);
            root = target ? target.aliasOf : null;
        }
    }
    return bindings;
}
// Split a comma-separated list at top level only (commas nested in
// brackets, braces or parentheses do not split).
function splitTopLevel(text) {
    const parts = [];
    let depth = 0;
    let current = "";
    for (const ch of text) {
        if (ch === "(" || ch === "[" || ch === "{")
            depth += 1;
        else if (ch === ")" || ch === "]" || ch === "}")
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
    return parts;
}
// Identifiers a value expression exposes by reference: a bare
// identifier, or the data-property values of an object/array
// literal. Function values and method bodies expose nothing — a
// method merely mentioning a binding does not hand its reference
// to an importer.
function exposedIdentifiers(valueText) {
    const found = new Set();
    const text = valueText.trim();
    const bare = text.match(new RegExp(`^(${IDENT})$`));
    if (bare) {
        found.add(bare[1]);
        return found;
    }
    const memberRoot = text.match(new RegExp(`^(${IDENT})\\s*(?:\\.|\\[)`));
    if (memberRoot) {
        found.add(memberRoot[1]);
        return found;
    }
    if (text.startsWith("{") || text.startsWith("[")) {
        const isObject = text.startsWith("{");
        const inner = text.slice(1, text.lastIndexOf(isObject ? "}" : "]"));
        for (const part of splitTopLevel(inner)) {
            const entry = part.trim();
            if (entry === "")
                continue;
            if (!isObject) {
                for (const id of exposedIdentifiers(entry))
                    found.add(id);
                continue;
            }
            // A getter is invoked by mere property access, so a getter
            // that returns a binding (or a member of one) hands that
            // reference to whoever holds the exported object.
            if (/^get\s+/.test(entry)) {
                const returned = entry.match(new RegExp(`\\breturn\\s+(${IDENT})\\b`));
                if (returned)
                    found.add(returned[1]);
                continue;
            }
            if (new RegExp(`^(?:get\\s+|set\\s+|async\\s+)*${IDENT}\\s*\\(`).test(entry))
                continue;
            let colon = -1;
            let depth = 0;
            for (let k = 0; k < entry.length; k += 1) {
                const ch = entry[k];
                if (ch === "(" || ch === "[" || ch === "{")
                    depth += 1;
                else if (ch === ")" || ch === "]" || ch === "}")
                    depth -= 1;
                else if (ch === ":" && depth === 0) {
                    colon = k;
                    break;
                }
            }
            if (colon === -1) {
                const shorthand = entry.match(new RegExp(`^(${IDENT})$`));
                if (shorthand)
                    found.add(shorthand[1]);
                continue;
            }
            const value = entry.slice(colon + 1).trim();
            if (/^(?:async\s+)?function\b/.test(value) || value.includes("=>"))
                continue;
            for (const id of exposedIdentifiers(value))
                found.add(id);
        }
    }
    return found;
}
// The literal text of an exported value starting at valueStart in
// the view: a balanced object/array literal, or the text up to the
// end of the statement.
function exportValueText(view, valueStart) {
    let i = valueStart;
    while (i < view.length && /\s/.test(view[i]))
        i += 1;
    if (view[i] === "{") {
        const close = matchBrace(view, i);
        return close === -1 ? view.slice(i) : view.slice(i, close + 1);
    }
    if (view[i] === "[") {
        let depth = 0;
        for (let k = i; k < view.length; k += 1) {
            if (view[k] === "[")
                depth += 1;
            else if (view[k] === "]") {
                depth -= 1;
                if (depth === 0)
                    return view.slice(i, k + 1);
            }
        }
        return view.slice(i);
    }
    const end = view.slice(i).search(/[;\n]/);
    return end === -1 ? view.slice(i) : view.slice(i, i + end);
}
// The literal text of a binding's initialiser value in the view,
// from its recorded value start to the matching close (for object
// and array literals) or the end of the statement.
function bindingValueText(view, binding) {
    let i = binding.valueStart;
    while (i < view.length && /\s/.test(view[i]))
        i += 1;
    if (view[i] === "{" || view[i] === "[") {
        const close = view[i] === "{" ? matchBrace(view, i)
            : (() => {
                let d = 0;
                for (let k = i; k < view.length; k += 1) {
                    if (view[k] === "[")
                        d += 1;
                    else if (view[k] === "]") {
                        d -= 1;
                        if (d === 0)
                            return k;
                    }
                }
                return -1;
            })();
        return close === -1 ? view.slice(i) : view.slice(i, close + 1);
    }
    const end = view.slice(i).search(/[;\n]/);
    return end === -1 ? view.slice(i) : view.slice(i, i + end);
}
// Find the end (exclusive) of a function whose body opens at the "{"
// at openIdx, or of an arrow expression body starting at exprStart.
function bodyEnd(view, openIdx) {
    const close = matchBrace(view, openIdx);
    return close === -1 ? view.length : close + 1;
}
function arrowBodyEnd(view, arrowIdx) {
    // view[arrowIdx..] starts just after "=>".
    let i = arrowIdx;
    while (i < view.length && /\s/.test(view[i]))
        i += 1;
    if (view[i] === "{")
        return bodyEnd(view, i);
    // Expression body: ends at the first top-level "," ";" or newline.
    let depth = 0;
    for (let j = i; j < view.length; j += 1) {
        const ch = view[j];
        if (ch === "(" || ch === "[" || ch === "{")
            depth += 1;
        else if (ch === ")" || ch === "]" || ch === "}") {
            if (depth === 0)
                return j;
            depth -= 1;
        }
        else if (depth === 0 && (ch === "," || ch === ";" || ch === "\n"))
            return j;
    }
    return view.length;
}
// Identifiers bound by a destructuring pattern's contents (the
// inside of a "{ ... }" or "[ ... ]" pattern): for an object entry
// the binding is the name after ":" when renamed, otherwise the
// name itself; array elements bind directly. Defaults are stripped
// and nested patterns contribute their inner bindings.
function patternBindingNames(pattern) {
    const names = [];
    for (const rawPart of splitTopLevel(pattern)) {
        let part = rawPart.trim();
        if (part === "")
            continue;
        part = part.replace(/^\.\.\.\s*/, "");
        // A top-level ":" renames the binding ({ a: b } binds b, and
        // { a: { ... } } binds the nested pattern's names).
        let depth = 0;
        let colon = -1;
        for (let k = 0; k < part.length; k += 1) {
            const ch = part[k];
            if (ch === "(" || ch === "[" || ch === "{")
                depth += 1;
            else if (ch === ")" || ch === "]" || ch === "}")
                depth -= 1;
            else if (ch === ":" && depth === 0) {
                colon = k;
                break;
            }
        }
        if (colon !== -1)
            part = part.slice(colon + 1).trim();
        // Strip a top-level default value.
        depth = 0;
        for (let k = 0; k < part.length; k += 1) {
            const ch = part[k];
            if (ch === "(" || ch === "[" || ch === "{")
                depth += 1;
            else if (ch === ")" || ch === "]" || ch === "}")
                depth -= 1;
            else if (ch === "=" && depth === 0 && part[k + 1] !== "=" && part[k + 1] !== ">") {
                part = part.slice(0, k).trim();
                break;
            }
        }
        if (part.startsWith("{") || part.startsWith("[")) {
            const closer = part.startsWith("{") ? "}" : "]";
            const end = part.lastIndexOf(closer);
            if (end > 0)
                names.push(...patternBindingNames(part.slice(1, end)));
        }
        else {
            const found = part.match(new RegExp(`^(${IDENT})$`));
            if (found)
                names.push(found[1]);
        }
    }
    return names;
}
// Names bound by ONE parameter-list entry: a plain name, or every
// name a destructured parameter binds ({ a }, { a: b }, [first]).
// A destructured parameter is a member of the argument, so each
// name it binds is seeded from that parameter position.
function paramPartNames(rawPart) {
    let part = rawPart.trim();
    if (part === "")
        return [];
    part = part.replace(/^\.\.\.\s*/, "");
    if (part.startsWith("{") || part.startsWith("[")) {
        const open = part[0];
        const closeCh = open === "{" ? "}" : "]";
        let depth = 0;
        let end = -1;
        for (let k = 0; k < part.length; k += 1) {
            if (part[k] === open)
                depth += 1;
            else if (part[k] === closeCh) {
                depth -= 1;
                if (depth === 0) {
                    end = k;
                    break;
                }
            }
        }
        if (end !== -1)
            return patternBindingNames(part.slice(1, end));
        return [];
    }
    let depth = 0;
    for (let k = 0; k < part.length; k += 1) {
        const ch = part[k];
        if (ch === "(" || ch === "[" || ch === "{")
            depth += 1;
        else if (ch === ")" || ch === "]" || ch === "}")
            depth -= 1;
        else if (ch === "=" && depth === 0 && part[k + 1] !== "=" && part[k + 1] !== ">") {
            part = part.slice(0, k);
            break;
        }
    }
    const match = part.trim().match(new RegExp(`^(${IDENT})$`));
    return match ? [match[1]] : [];
}
function paramNames(paramsText) {
    const names = [];
    for (const part of splitTopLevel(paramsText)) {
        names.push(...paramPartNames(part));
    }
    return names;
}
// Parameter names grouped by parameter position, so a destructured
// parameter keeps all of its bound names at its own position.
function paramGroups(paramsText) {
    return splitTopLevel(paramsText).map((part) => paramPartNames(part));
}
// Candidate collection. Each candidate: { name, start, sliceStart,
// sliceEnd, params, exportedHint, kind } where the slice is the
// function's own source in a form the extractor accepts (a
// declaration, or a const binding for bound/property shapes).
//
// Function-finding walks the shared tree-sitter parse of the file
// (src/parser/parse.js): the grammar decides what is a function and
// where it starts and ends, so the hand-written text scanning this
// collection used to do is gone. The positional gates the
// collection has always applied are kept exactly, because they are
// part of what discovery reports: declarations, bindings and
// export assignments must begin a line of the code view (only
// spaces and tabs before them, comments blanked there) at brace
// depth 0, and property and method shapes are collected only
// outside the slices of those first three shapes. Two behaviours
// of the text collection are preserved deliberately, for the same
// reason:
//   - An async arrow with a parenthesised parameter list bound to
//     a name or an export (const f = async (x) => ..., exports.f =
//     async (x) => ...) is not collected: the text collection's
//     paren matching never landed on its parameter list, so those
//     functions have never been reported. The same shape as an
//     object property IS collected, as it was before.
//   - A function handed back from a ternary branch (cond ? name :
//     function ...) is collected under the branch name, the shape
//     the text collection's property pattern produced.
function collectCandidates(source, view, depths) {
    const candidates = [];
    const seenStarts = new Set();
    const push = (candidate) => {
        if (seenStarts.has(candidate.start))
            return;
        seenStarts.add(candidate.start);
        candidates.push(candidate);
    };
    // Only spaces and tabs precede idx on its line of the code view.
    const atLineStart = (idx) => {
        const lineStart = view.lastIndexOf("\n", idx - 1) + 1;
        for (let k = lineStart; k < idx; k += 1) {
            if (view[k] !== " " && view[k] !== "\t")
                return false;
        }
        return true;
    };
    // True when a function-shaped node carries an async prefix (an
    // "async" token before its parameter list).
    const hasAsyncPrefix = (node) => {
        for (let i = 0; i < node.childCount; i += 1) {
            const child = node.child(i);
            if (child.type === "async")
                return true;
            if (child.type === "function" || child.type === "formal_parameters" ||
                child.type === "identifier" || child.type === "statement_block")
                return false;
        }
        return false;
    };
    // The index of a function node's "function" keyword. The slice of
    // a rebuilt binding starts there; the async prefix, when present,
    // is re-added by extractorSourceFor from candidate.async.
    const functionKeywordStart = (node) => {
        for (let i = 0; i < node.childCount; i += 1) {
            const child = node.child(i);
            if (child.type === "function")
                return child.startIndex;
        }
        return node.startIndex;
    };
    // Parameter names read from the view text between the parentheses
    // of a formal parameter list, exactly as the collection has
    // always read them (the view blanks literal contents, so a comma
    // inside a default value's string is never a separator).
    const formalParams = (paramsNode) => paramNames(view.slice(paramsNode.startIndex + 1, paramsNode.endIndex - 1));
    // The candidate for a function expression or arrow function
    // handed over as a property value (an object pair, or a ternary
    // branch under the branch's name), or null when the shape is not
    // collected: generator expressions never are, and an arrow with a
    // lone unparenthesised parameter is not collected in this
    // position either.
    const propertyValueCandidate = (value, name, start) => {
        if (value.type === "function_expression") {
            const paramsNode = value.childForFieldName("parameters");
            const bodyNode = value.childForFieldName("body");
            if (!paramsNode || !bodyNode)
                return null;
            return {
                name, start, kind: "property",
                sliceStart: functionKeywordStart(value), sliceEnd: bodyNode.endIndex,
                params: formalParams(paramsNode),
                exportedHint: false, rebuildAsBinding: true,
                async: hasAsyncPrefix(value),
            };
        }
        if (value.type === "arrow_function") {
            const paramsNode = value.childForFieldName("parameters");
            const bodyNode = value.childForFieldName("body");
            if (!paramsNode || !bodyNode)
                return null;
            return {
                name, start, kind: "property",
                sliceStart: paramsNode.startIndex,
                sliceEnd: arrowBodyEnd(view, bodyNode.startIndex),
                params: formalParams(paramsNode),
                exportedHint: false, rebuildAsBinding: true,
                async: hasAsyncPrefix(value),
            };
        }
        return null;
    };
    const declarations = [];
    const bound = [];
    const exportAssigned = [];
    const properties = [];
    const methods = [];
    const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "with",
        "function", "return", "typeof", "new", "else", "do"]);
    const tree = parseJavaScript(source);
    const stack = [tree.rootNode];
    while (stack.length > 0) {
        const node = stack.pop();
        for (let i = node.childCount - 1; i >= 0; i -= 1) {
            stack.push(node.child(i));
        }
        if (node.type === "function_declaration" || node.type === "generator_function_declaration") {
            // A. Function declarations, optionally exported / async.
            const nameNode = node.childForFieldName("name");
            const paramsNode = node.childForFieldName("parameters");
            const bodyNode = node.childForFieldName("body");
            if (!nameNode || !paramsNode || !bodyNode)
                continue;
            const statement = node.parent && node.parent.type === "export_statement"
                ? node.parent : node;
            const defStart = statement.startIndex;
            if (!atLineStart(defStart) || depths[defStart] !== 0)
                continue;
            declarations.push({
                name: nameNode.text, start: defStart, kind: "declaration",
                sliceStart: node.startIndex, sliceEnd: bodyNode.endIndex,
                params: formalParams(paramsNode),
                exportedHint: statement !== node,
            });
        }
        else if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
            // B. Variable bindings of a function or arrow expression,
            // optionally exported (ES modules). Only the first declarator
            // can carry the binding: the text collection matched it
            // directly after the keyword.
            const statement = node.parent && node.parent.type === "export_statement"
                ? node.parent : node;
            const defStart = statement.startIndex;
            if (!atLineStart(defStart) || depths[defStart] !== 0)
                continue;
            let declarator = null;
            for (let i = 0; i < node.childCount; i += 1) {
                if (node.child(i).type === "variable_declarator") {
                    declarator = node.child(i);
                    break;
                }
            }
            if (!declarator)
                continue;
            const nameNode = declarator.childForFieldName("name");
            const value = declarator.childForFieldName("value");
            if (!nameNode || nameNode.type !== "identifier" || !value)
                continue;
            const base = {
                name: nameNode.text, start: defStart, kind: "bound",
                sliceStart: defStart + (statement !== node ? "export ".length : 0),
                exportedHint: statement !== node,
            };
            if (value.type === "function_expression") {
                const paramsNode = value.childForFieldName("parameters");
                const bodyNode = value.childForFieldName("body");
                if (!paramsNode || !bodyNode)
                    continue;
                bound.push({ ...base, sliceEnd: bodyNode.endIndex, params: formalParams(paramsNode) });
            }
            else if (value.type === "arrow_function") {
                const paramsNode = value.childForFieldName("parameters");
                const bodyNode = value.childForFieldName("body");
                if (!bodyNode)
                    continue;
                if (paramsNode) {
                    // Preserved behaviour (see the header): an async arrow
                    // with a parenthesised parameter list is not collected
                    // in binding position.
                    if (hasAsyncPrefix(value))
                        continue;
                    bound.push({
                        ...base, sliceEnd: arrowBodyEnd(view, bodyNode.startIndex),
                        params: formalParams(paramsNode),
                    });
                }
                else {
                    const single = value.childForFieldName("parameter");
                    if (!single)
                        continue;
                    bound.push({
                        ...base, sliceEnd: arrowBodyEnd(view, bodyNode.startIndex),
                        params: [single.text],
                    });
                }
            }
        }
        else if (node.type === "assignment_expression") {
            // C. exports.name = <function/arrow> (CommonJS property
            // export). The line and depth gates are applied to the start
            // of the exports expression, which is what keeps a nested or
            // mid-line assignment (a chain, a parenthesised statement, a
            // later entry in a comma sequence) from being collected, as
            // before.
            const left = node.childForFieldName("left");
            if (!left || left.type !== "member_expression")
                continue;
            let plainAssign = false;
            for (let i = 0; i < node.childCount; i += 1) {
                if (node.child(i).type === "=") {
                    plainAssign = true;
                    break;
                }
            }
            if (!plainAssign)
                continue;
            const object = left.childForFieldName("object");
            const property = left.childForFieldName("property");
            if (!object || !property || property.type !== "property_identifier")
                continue;
            const isExportsObject = (object.type === "identifier" && object.text === "exports") ||
                (object.type === "member_expression" &&
                    object.childForFieldName("object") !== null &&
                    object.childForFieldName("object").type === "identifier" &&
                    object.childForFieldName("object").text === "module" &&
                    object.childForFieldName("property") !== null &&
                    object.childForFieldName("property").type === "property_identifier" &&
                    object.childForFieldName("property").text === "exports");
            if (!isExportsObject)
                continue;
            const defStart = left.startIndex;
            if (!atLineStart(defStart) || depths[defStart] !== 0)
                continue;
            const value = node.childForFieldName("right");
            if (!value)
                continue;
            const base = {
                name: property.text, start: defStart, kind: "export-assignment",
                exportedHint: true, rebuildAsBinding: true,
            };
            if (value.type === "function_expression") {
                const paramsNode = value.childForFieldName("parameters");
                const bodyNode = value.childForFieldName("body");
                if (!paramsNode || !bodyNode)
                    continue;
                exportAssigned.push({
                    ...base, sliceStart: functionKeywordStart(value),
                    sliceEnd: bodyNode.endIndex, params: formalParams(paramsNode),
                    async: hasAsyncPrefix(value),
                });
            }
            else if (value.type === "arrow_function") {
                const paramsNode = value.childForFieldName("parameters");
                const bodyNode = value.childForFieldName("body");
                if (!bodyNode)
                    continue;
                const isAsync = hasAsyncPrefix(value);
                // Preserved behaviour (see the header): an async arrow
                // with a parenthesised parameter list is not collected in
                // export-assignment position either.
                if (paramsNode && isAsync)
                    continue;
                if (paramsNode) {
                    exportAssigned.push({
                        ...base, sliceStart: paramsNode.startIndex,
                        sliceEnd: arrowBodyEnd(view, bodyNode.startIndex),
                        params: formalParams(paramsNode), async: isAsync,
                    });
                }
                else {
                    const single = value.childForFieldName("parameter");
                    if (!single)
                        continue;
                    exportAssigned.push({
                        ...base, sliceStart: single.startIndex,
                        sliceEnd: arrowBodyEnd(view, bodyNode.startIndex),
                        params: [single.text], async: isAsync,
                    });
                }
            }
        }
        else if (node.type === "pair") {
            // D. Object-property functions. Collected here and filtered
            // below, once the A/B/C slices are known.
            const key = node.childForFieldName("key");
            const value = node.childForFieldName("value");
            if (!key || key.type !== "property_identifier" || !value)
                continue;
            const candidate = propertyValueCandidate(value, key.text, key.startIndex);
            if (candidate)
                properties.push(candidate);
        }
        else if (node.type === "ternary_expression") {
            // D. A function handed back from a ternary branch, under the
            // branch name (see the header).
            const consequence = node.childForFieldName("consequence");
            if (!consequence || consequence.type !== "identifier")
                continue;
            let alternate = null;
            let pastColon = false;
            for (let i = 0; i < node.childCount; i += 1) {
                const child = node.child(i);
                if (child.type === ":") {
                    pastColon = true;
                    continue;
                }
                if (pastColon && (child.type === "function_expression" || child.type === "arrow_function")) {
                    alternate = child;
                    break;
                }
            }
            if (!alternate)
                continue;
            const candidate = propertyValueCandidate(alternate, consequence.text, consequence.startIndex);
            if (candidate)
                properties.push(candidate);
        }
        else if (node.type === "method_definition") {
            // D. Method shorthand in objects and classes, including
            // getters, setters, static and async methods. Generator
            // methods are not collected, as before.
            const nameNode = node.childForFieldName("name");
            if (!nameNode || nameNode.type !== "property_identifier")
                continue;
            if (KEYWORDS.has(nameNode.text))
                continue;
            let generator = false;
            for (let i = 0; i < node.childCount; i += 1) {
                if (node.child(i).type === "*") {
                    generator = true;
                    break;
                }
            }
            if (generator)
                continue;
            const paramsNode = node.childForFieldName("parameters");
            const bodyNode = node.childForFieldName("body");
            if (!paramsNode || !bodyNode)
                continue;
            methods.push({
                name: nameNode.text, start: nameNode.startIndex, kind: "method",
                sliceStart: nameNode.startIndex, sliceEnd: bodyNode.endIndex,
                params: formalParams(paramsNode),
                exportedHint: false, rebuildAsBinding: true, methodShorthand: true,
            });
        }
    }
    // Property and method shapes are only collected outside any
    // function body found above (the A/B/C slices), and inside at
    // least one level of braces.
    const ranges = [...declarations, ...bound, ...exportAssigned]
        .map((c) => ({ start: c.sliceStart, end: c.sliceEnd }));
    const insideFunction = (idx) => ranges.some((r) => idx > r.start && idx < r.end);
    for (const candidate of declarations)
        push(candidate);
    for (const candidate of bound)
        push(candidate);
    for (const candidate of exportAssigned)
        push(candidate);
    for (const candidate of properties) {
        if (depths[candidate.start] < 1)
            continue;
        if (insideFunction(candidate.start))
            continue;
        push(candidate);
    }
    for (const candidate of methods) {
        if (depths[candidate.start] < 1)
            continue;
        if (insideFunction(candidate.start))
            continue;
        push(candidate);
    }
    candidates.sort((a, b) => a.start - b.start);
    return candidates;
}
// Count anonymous inline callbacks in a file (D4): function
// expressions with no name that are not bound to a name/property, and
// arrow functions used directly as call arguments. Named candidates'
// own spans are excluded so a bound arrow is never double-counted.
function countAnonymous(view, candidates) {
    const spans = candidates.map((c) => ({ start: c.sliceStart, end: c.sliceEnd }));
    const insideNamed = (idx) => spans.some((s) => idx >= s.start && idx < s.end);
    let count = 0;
    let m;
    const anonFn = /(?<![A-Za-z_$][\w$]*\s*=\s*)(?<![A-Za-z_$][\w$]*\s*:\s*)function\s*\(/g;
    while ((m = anonFn.exec(view)) !== null) {
        // A named candidate may start at the same function keyword (bound
        // expression with an inner name is still bound); the lookbehinds
        // cover the plain binding forms, and candidate spans cover the
        // rest when the expression sits at a candidate's value start.
        if (candidates.some((c) => c.sliceStart <= m.index && m.index < c.sliceStart + 12 && c.kind !== "declaration"))
            continue;
        void insideNamed;
        count += 1;
    }
    const anonArrow = /(?:\(|,)\s*(?:async\s+)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>/g;
    while ((m = anonArrow.exec(view)) !== null) {
        const idx = m.index;
        // Bound arrows are preceded by "=", not "(" or "," at statement
        // level; an arrow inside a candidate's body (a callback the
        // function itself uses) still counts as an anonymous callback in
        // this file, which is what D4 asks to count.
        void idx;
        count += 1;
    }
    return count;
}
// ---------------------------------------------------------------------------
// Eligibility classification
// ---------------------------------------------------------------------------
const MUTATING_METHODS = ["push", "pop", "shift", "unshift", "splice",
    "sort", "reverse", "fill", "copyWithin", "set", "delete", "clear", "add"];
// Specific plain-language reasons for constructs the extractor also
// turns away, worded the way the corpus ground truth words them.
// Checked in source order of first appearance.
function specificReason(viewSlice, rawSlice) {
    // The fs check runs on the raw slice: the code view blanks string
    // contents, so the module name in require("fs") is only visible in
    // the original text.
    if (/\brequire\s*\(\s*['"](?:node:)?fs['"]\s*\)|\bfrom\s+['"](?:node:)?fs['"]/.test(rawSlice)) {
        return "Filesystem access via require('fs')";
    }
    const checks = [
        { pattern: /\blocalStorage\s*\.\s*setItem\b|\blocalStorage\s*\[[^\]]*\]\s*=/,
            reason: "Writes to browser localStorage (external state / I/O)" },
        { pattern: /\blocalStorage\b|\bsessionStorage\b/,
            reason: "Reads from browser localStorage (external state / I/O)" },
        { pattern: /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b/,
            reason: "Network access via fetch" },
        { pattern: /\brequire\s*\(\s*['"]fs['"]\s*\)|\brequire\s*\(\s*['"]node:fs['"]\s*\)/,
            reason: "Filesystem access via require('fs')" },
        { pattern: /\bdocument\s*\./,
            reason: "DOM access via document" },
        { pattern: /\bMath\s*\.\s*random\b/,
            reason: "Uses Math.random() (randomness)" },
        { pattern: /\bDate\s*\.\s*now\s*\(/,
            reason: "Uses Date.now() (wall clock)" },
        { pattern: /\bnew\s+Date\s*\(\s*\)/,
            reason: "Reads the wall clock via new Date() with no input" },
    ];
    let best = null;
    for (const check of checks) {
        const found = check.pattern.exec(viewSlice);
        if (found && (best === null || found.index < best.index)) {
            best = { index: found.index, reason: check.reason };
        }
    }
    return best ? best.reason : null;
}
// The function's own source in the form the extractor and the
// runner accept: the raw slice for declarations and bindings, and a
// rebuilt binding (or declaration, for method shorthand) for the
// property / export-assignment shapes. The scan runs exactly
// this source per function, so what was classified is what is run.
export function extractorSourceFor(source, candidate) {
    const rawSlice = source.slice(candidate.sliceStart, candidate.sliceEnd);
    return candidate.rebuildAsBinding
        ? (candidate.methodShorthand
            ? `function ${candidate.name}${rawSlice.slice(candidate.name.length)}`
            : `const ${candidate.name} = ${candidate.async ? "async " : ""}${rawSlice}`)
        : rawSlice;
}
function classifyFunction(source, view, candidate, bindings) {
    const rawSlice = source.slice(candidate.sliceStart, candidate.sliceEnd);
    const viewSlice = view.slice(candidate.sliceStart, candidate.sliceEnd);
    const extractorSource = extractorSourceFor(source, candidate);
    // 0. Parse-error policy: a function whose parse subtree contains
    // an ERROR node is turned away, never classified from a partial
    // reading of code the parser could not read cleanly.
    if (functionParseError(extractorSource) !== null) {
        return { eligible: false, reason: PARSE_ERROR_REASON };
    }
    // 1. Specific-reason constructs (same classification as the screen,
    // more specific wording).
    const specific = specificReason(viewSlice, rawSlice);
    if (specific)
        return { eligible: false, reason: specific };
    // Local names shadow module bindings.
    const locals = new Set(candidate.params);
    for (const decl of viewSlice.matchAll(/(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/g)) {
        locals.add(decl[1]);
    }
    for (const caught of viewSlice.matchAll(/catch\s*\(\s*([A-Za-z_$][\w$]*)/g)) {
        locals.add(caught[1]);
    }
    // Shared mutation screening for every target kind (input
    // arguments, module bindings, the receiver). A target is mutated
    // by a member-path write, a mutating method call, delete, or a
    // call that writes through its first argument: Object.assign,
    // Object.defineProperty, Reflect.set / Reflect.defineProperty,
    // and Object.freeze / Object.seal / Object.preventExtensions
    // (they change the target's property state just the same).
    // Indirect routes count the same as direct ones: a local alias
    // of the target — however it is bound: a direct declaration
    // (const y = obj, including member-path and optional-chain
    // aliases like const y = obj?.a), a destructuring declaration
    // (const { a } = obj; const [x] = arr), a later assignment
    // (let y; y = obj, including inside a comma sequence, or a
    // parenthesised group / sequence value: const y = (0, obj)), a
    // loop-element binding (for (const item of obj)), an inline
    // callback parameter (obj.forEach(item => ...)), a destructured
    // parameter's bound names, or an alias-of-alias chain — a
    // `with (target)` block whose bare names resolve against the
    // target, a target passed to a function defined in this body
    // or at module level in the same file that mutates its own
    // parameter, and, for module bindings, a module-level alias of
    // the binding.
    const STEP = `(?:\\s*(?:\\?\\.\\s*(?:${IDENT}|\\[[^\\]]*\\])|\\.\\s*${IDENT}|\\[[^\\]]*\\]))`;
    const mutatesTargetIn = (text, esc) => new RegExp(`\\b${esc}${STEP}+\\s*(?:\\+\\+|--|\\+=|-=|\\*=|/=|%=|=(?!=))|` +
        `\\b${esc}\\s*(?:\\+\\+|--)|delete\\s+${esc}\\s*[.\\[]|` +
        `\\b${esc}${STEP}*\\.\\s*(?:${MUTATING_METHODS.join("|")})\\s*\\(|` +
        `\\bObject\\s*\\.\\s*assign\\s*\\(\\s*${esc}\\b|` +
        `\\bObject\\s*\\.\\s*(?:freeze|seal|preventExtensions)\\s*\\(\\s*${esc}\\b|` +
        `\\bObject\\s*\\.\\s*defineProperty\\s*\\(\\s*${esc}\\b|` +
        `\\bReflect\\s*\\.\\s*(?:set|defineProperty)\\s*\\(\\s*${esc}\\b`).test(text);
    const mutatesTarget = (esc) => mutatesTargetIn(viewSlice, esc);
    const patternBindings = patternBindingNames;
    const PATTERN = `(\\{(?:[^{}]|\\{[^{}]*\\})*\\}|\\[(?:[^\\[\\]]|\\[[^\\[\\]]*\\])*\\])`;
    const collectLocalAliases = (text, seeds) => {
        const aliases = new Set();
        let grew = true;
        while (grew) {
            grew = false;
            const sources = [...seeds, ...aliases];
            const srcAlt = sources.map(escapeRegExp).join("|");
            const add = (name) => {
                if (name && !aliases.has(name) && !seeds.includes(name)) {
                    aliases.add(name);
                    grew = true;
                }
            };
            // Direct declaration: (const|let|var) name = seed<member steps>
            // — the steps may use optional chaining (seed?.a).
            for (const decl of text.matchAll(new RegExp(`(?:const|let|var)\\s+(${IDENT})\\s*=\\s*(?:${srcAlt})${STEP}*\\s*(?:;|,|\\n|$)`, "g"))) {
                add(decl[1]);
            }
            // Destructured declaration: (const|let|var) { ... } / [ ... ]
            // = seed<member steps> binds each pattern name to a member of
            // the target, so writing through it writes the target.
            for (const decl of text.matchAll(new RegExp(`(?:const|let|var)\\s*${PATTERN}\\s*=\\s*(?:${srcAlt})${STEP}*\\s*(?:;|,|\\n|$)`, "g"))) {
                for (const name of patternBindings(decl[1].slice(1, -1)))
                    add(name);
            }
            // Assignment form: a name bound by a later assignment
            // (let y; y = seed) aliases the target just the same. The
            // statement may continue as a comma sequence (y = obj.a,
            // y.b = 1), so a comma also terminates the alias value.
            for (const decl of text.matchAll(new RegExp(`(?<![\\w$.])(${IDENT})\\s*=\\s*(?:${srcAlt})${STEP}*\\s*(?:;|,|\\n|$)`, "g"))) {
                add(decl[1]);
            }
            // Parenthesised values: a grouped value (const y = (obj))
            // and a comma-sequence value (const y = (0, obj); let y;
            // y = (1, obj)) both evaluate to their last operand, so
            // when that operand (after unwrapping nested groups) is a
            // source with member steps and the group is the value of a
            // plain declaration/assignment, the bound name aliases the
            // target just the same.
            for (let pIdx = 0; pIdx < text.length; pIdx++) {
                if (text[pIdx] !== "(")
                    continue;
                const pEnd = matchParen(text, pIdx);
                if (pEnd === -1)
                    continue;
                const parts = splitTopLevel(text.slice(pIdx + 1, pEnd));
                if (parts.length === 0)
                    continue;
                let last = parts[parts.length - 1].trim();
                while (last.startsWith("(") && matchParen(last, 0) === last.length - 1) {
                    const innerParts = splitTopLevel(last.slice(1, -1));
                    if (innerParts.length === 0)
                        break;
                    last = innerParts[innerParts.length - 1].trim();
                }
                if (!new RegExp(`^(?:${srcAlt})${STEP}*$`).test(last))
                    continue;
                const bind = text.slice(0, pIdx).match(new RegExp(`(?<![\\w$.])(${IDENT})\\s*=\\s*$`));
                if (bind)
                    add(bind[1]);
            }
            // Destructuring assignment: ({ ... } = seed) / [ ... ] = seed.
            for (const decl of text.matchAll(new RegExp(`\\(?\\s*${PATTERN}\\s*=\\s*(?:${srcAlt})${STEP}*\\s*(?:;|,|\\)|\\n|$)`, "g"))) {
                for (const name of patternBindings(decl[1].slice(1, -1)))
                    add(name);
            }
            // Loop-element bindings: for (const item of seed) / for
            // (const [k, v] of Object.entries(seed)) bind each name to
            // an element/member of the iterated value, which mentions a
            // source in its expression. Writing through such a name
            // writes the target's elements.
            let forMatch;
            const forRe = /\bfor\s*\(/g;
            while ((forMatch = forRe.exec(text)) !== null) {
                const parenIdx = text.indexOf("(", forMatch.index);
                const parenEnd = matchParen(text, parenIdx);
                if (parenEnd === -1)
                    continue;
                const header = text.slice(parenIdx + 1, parenEnd);
                const mentionsSource = (expr) => sources.some((s) => new RegExp(`\\b${escapeRegExp(s)}\\b`).test(expr));
                const patHeader = header.match(new RegExp(`^\\s*(?:const|let|var)?\\s*${PATTERN}\\s+(?:of|in)\\s+([\\s\\S]+)$`));
                if (patHeader && mentionsSource(patHeader[2])) {
                    for (const name of patternBindings(patHeader[1].slice(1, -1)))
                        add(name);
                    continue;
                }
                const idHeader = header.match(new RegExp(`^\\s*(?:const|let|var)?\\s*(${IDENT})\\s+(?:of|in)\\s+([\\s\\S]+)$`));
                if (idHeader && mentionsSource(idHeader[2]))
                    add(idHeader[1]);
            }
            // Inline callback parameters: seed.forEach(item => ...),
            // seed.map(item => ...), seed.filter/find/some/every/
            // flatMap (element is the first parameter), seed.sort(a, b)
            // (both parameters are elements) and seed.reduce((acc,
            // item) => ..., init) (the element is the second parameter;
            // the accumulator is not an element of the target). The
            // callback may be an arrow or a function expression, with a
            // plain, parenthesised or destructured parameter list.
            const CALLBACK_PARAMS = {
                forEach: [0], map: [0], filter: [0], find: [0], findIndex: [0],
                findLast: [0], findLastIndex: [0], some: [0], every: [0],
                flatMap: [0], sort: [0, 1], reduce: [1], reduceRight: [1],
            };
            const cbRe = new RegExp(`\\b(?:${srcAlt})\\b${STEP}*?\\.\\s*(${Object.keys(CALLBACK_PARAMS).join("|")})\\s*\\(`, "g");
            let cbMatch;
            while ((cbMatch = cbRe.exec(text)) !== null) {
                const parenIdx = cbMatch.index + cbMatch[0].length - 1;
                const parenEnd = matchParen(text, parenIdx);
                if (parenEnd === -1)
                    continue;
                const args = splitTopLevel(text.slice(parenIdx + 1, parenEnd));
                if (args.length === 0)
                    continue;
                const cb = args[0].trim();
                let cbParamsText = null;
                if (/^(?:async\s+)?function\b/.test(cb)) {
                    const open = cb.indexOf("(");
                    const close = open === -1 ? -1 : matchParen(cb, open);
                    if (close === -1)
                        continue;
                    cbParamsText = cb.slice(open + 1, close);
                }
                else if (cb.startsWith("(")) {
                    const close = matchParen(cb, 0);
                    if (close === -1)
                        continue;
                    cbParamsText = cb.slice(1, close);
                }
                else {
                    const single = cb.match(new RegExp(`^(${IDENT})\\s*=>`));
                    if (single)
                        cbParamsText = single[1];
                }
                if (cbParamsText === null)
                    continue;
                const groups = paramGroups(cbParamsText);
                for (const idx of CALLBACK_PARAMS[cbMatch[1]]) {
                    if (groups[idx])
                        for (const name of groups[idx])
                            add(name);
                }
            }
        }
        return aliases;
    };
    const mutatesViaAliases = (seeds) => {
        for (const alias of collectLocalAliases(viewSlice, seeds)) {
            if (mutatesTarget(escapeRegExp(alias)))
                return true;
        }
        return false;
    };
    // A `with (target) { ... }` block resolves bare names against the
    // target object, so a bare assignment, delete or mutating-method
    // call inside the block writes the target invisibly to the
    // member-path patterns above.
    const mutatesViaWith = (seeds) => {
        const srcAlt = seeds.map(escapeRegExp).join("|");
        const withRe = new RegExp(`\\bwith\\s*\\(\\s*(?:${srcAlt})\\b`, "g");
        let wm;
        while ((wm = withRe.exec(viewSlice)) !== null) {
            const parenIdx = viewSlice.indexOf("(", wm.index);
            const parenEnd = matchParen(viewSlice, parenIdx);
            if (parenEnd === -1)
                continue;
            let j = parenEnd + 1;
            while (j < viewSlice.length && /\s/.test(viewSlice[j]))
                j += 1;
            let block;
            if (viewSlice[j] === "{") {
                const close = matchBrace(viewSlice, j);
                block = viewSlice.slice(j, close === -1 ? viewSlice.length : close + 1);
            }
            else {
                const end = viewSlice.indexOf(";", j);
                block = viewSlice.slice(j, end === -1 ? viewSlice.length : end + 1);
            }
            if (new RegExp(`(?:^|[;{\\n])\\s*(?:${IDENT}\\s*(?:=(?!=|>)|\\+=|-=|\\*=|/=|%=|\\+\\+|--)|` +
                `(?:\\+\\+|--)\\s*${IDENT}|delete\\s+${IDENT}|` +
                `(?:${MUTATING_METHODS.join("|")})\\s*\\()`).test(block))
                return true;
        }
        return false;
    };
    // One-level interprocedural route: a target passed as an argument
    // to a function defined in this same body or at module level in
    // the same file that mutates its own
    // corresponding parameter. Only member-level mutation of the
    // callee's parameter counts (member-path writes, mutating methods,
    // delete, first-argument library calls, or the same through an
    // alias inside the callee) — a bare reassignment or ++ of the
    // callee's parameter only rebinds its local copy.
    const calleeParamMutated = (bodyText, param) => {
        const memberPatternFor = (esc) => new RegExp(`\\b${esc}${STEP}+\\s*(?:\\+\\+|--|\\+=|-=|\\*=|/=|%=|=(?!=))|` +
            `delete\\s+${esc}\\s*[.\\[]|` +
            `\\b${esc}${STEP}*\\.\\s*(?:${MUTATING_METHODS.join("|")})\\s*\\(|` +
            `\\bObject\\s*\\.\\s*assign\\s*\\(\\s*${esc}\\b|` +
            `\\bObject\\s*\\.\\s*(?:freeze|seal|preventExtensions)\\s*\\(\\s*${esc}\\b|` +
            `\\bObject\\s*\\.\\s*defineProperty\\s*\\(\\s*${esc}\\b|` +
            `\\bReflect\\s*\\.\\s*(?:set|defineProperty)\\s*\\(\\s*${esc}\\b`);
        if (memberPatternFor(escapeRegExp(param)).test(bodyText))
            return true;
        for (const alias of collectLocalAliases(bodyText, [param])) {
            if (memberPatternFor(escapeRegExp(alias)).test(bodyText))
                return true;
        }
        return false;
    };
    let cachedLocalFunctions = null;
    const localFunctions = () => {
        if (cachedLocalFunctions)
            return cachedLocalFunctions;
        // Callees are resolved from BOTH the candidate's own body
        // (nested helpers) and the module scope of the same file
        // (top-level helpers, defined before or after the candidate,
        // as declarations or const-arrow bindings) — a helper does
        // not stop mutating its parameter just because it sits
        // outside the candidate's slice. Calls are still only looked
        // for inside the candidate's own slice.
        const fns = [];
        const seenFn = new Set();
        const scanFunctions = (text) => {
            let fm;
            const boundFn = new RegExp(`(?:const|let|var)\\s+(${IDENT})\\s*=\\s*(?:async\\s+)?(?:function\\s*(?:${IDENT}\\s*)?\\(([^)]*)\\)|\\(([^)]*)\\)\\s*=>|(${IDENT})\\s*=>)`, "g");
            while ((fm = boundFn.exec(text)) !== null) {
                let j = fm.index + fm[0].length;
                while (j < text.length && /\s/.test(text[j]))
                    j += 1;
                let bodyText = "";
                if (text[j] === "{") {
                    const close = matchBrace(text, j);
                    bodyText = text.slice(j, close === -1 ? text.length : close + 1);
                }
                else {
                    bodyText = text.slice(j, arrowBodyEnd(text, j));
                }
                const paramsText = fm[2] ?? fm[3] ?? fm[4] ?? "";
                const key = `${fm[1]}|${paramsText}|${bodyText}`;
                if (seenFn.has(key))
                    continue;
                seenFn.add(key);
                fns.push({
                    name: fm[1], params: paramNames(paramsText),
                    paramGroups: paramGroups(paramsText), bodyText,
                });
            }
            const declFn = new RegExp(`function\\s+(${IDENT})\\s*\\(([^)]*)\\)\\s*\\{`, "g");
            while ((fm = declFn.exec(text)) !== null) {
                const braceIdx = fm.index + fm[0].length - 1;
                const close = matchBrace(text, braceIdx);
                const bodyText = text.slice(braceIdx, close === -1 ? text.length : close + 1);
                const key = `${fm[1]}|${fm[2]}|${bodyText}`;
                if (seenFn.has(key))
                    continue;
                seenFn.add(key);
                fns.push({
                    name: fm[1], params: paramNames(fm[2]),
                    paramGroups: paramGroups(fm[2]), bodyText,
                });
            }
        };
        scanFunctions(viewSlice);
        scanFunctions(view);
        cachedLocalFunctions = fns;
        return fns;
    };
    const mutatesViaLocalCall = (seeds) => {
        const seedSet = new Set(seeds);
        for (const fn of localFunctions()) {
            if (seedSet.has(fn.name))
                continue;
            const callRe = new RegExp(`\\b${escapeRegExp(fn.name)}\\s*\\(`, "g");
            let cm;
            while ((cm = callRe.exec(viewSlice)) !== null) {
                const parenIdx = cm.index + cm[0].length - 1;
                const parenEnd = matchParen(viewSlice, parenIdx);
                if (parenEnd === -1)
                    continue;
                let after = parenEnd + 1;
                while (after < viewSlice.length && /\s/.test(viewSlice[after]))
                    after += 1;
                // A definition's parameter list is followed by its body
                // brace; a call never is. Skip definition occurrences.
                if (viewSlice[after] === "{")
                    continue;
                const args = splitTopLevel(viewSlice.slice(parenIdx + 1, parenEnd));
                const groups = fn.paramGroups ?? fn.params.map((p) => [p]);
                for (let ai = 0; ai < args.length && ai < groups.length; ai += 1) {
                    const argRoot = args[ai].trim().match(new RegExp(`^(${IDENT})\\b`));
                    if (!argRoot || !seedSet.has(argRoot[1]))
                        continue;
                    // A destructured callee parameter binds several names
                    // from this one argument position; check them all.
                    for (const paramName of groups[ai]) {
                        if (calleeParamMutated(fn.bodyText, paramName))
                            return true;
                    }
                }
            }
        }
        return false;
    };
    // 2. Module-level mutable state (extension (a) in the header).
    for (const [name, binding] of bindings) {
        if (name === candidate.name || locals.has(name) || binding.imported)
            continue;
        // Module-level aliases of this binding that are not shadowed
        // by a local declaration of the same name in this function.
        const moduleAliasNames = [...(binding.moduleAliases ?? [])]
            .filter((a) => a !== candidate.name && !locals.has(a));
        const seeds = [name, ...moduleAliasNames];
        const localAliases = collectLocalAliases(viewSlice, seeds);
        const referenced = localAliases.size > 0 ||
            seeds.some((n) => new RegExp(`\\b${escapeRegExp(n)}\\b`).test(viewSlice));
        if (!referenced)
            continue;
        const esc = escapeRegExp(name);
        const mutatesBinding = new RegExp(`\\b${esc}\\s*(?:\\+\\+|--|\\+=|-=|\\*=|/=|%=|=(?!=|>|\\s*=>))`).test(viewSlice);
        const allSeeds = [...seeds, ...localAliases];
        const mutatesContents = binding.objectLike && (mutatesTarget(esc) ||
            moduleAliasNames.some((a) => mutatesTarget(escapeRegExp(a))) ||
            [...localAliases].some((a) => mutatesTarget(escapeRegExp(a))) ||
            mutatesViaWith(allSeeds) || mutatesViaLocalCall(allSeeds));
        if (mutatesBinding) {
            return { eligible: false,
                reason: `Reads and mutates module-level state (${name})` };
        }
        if (mutatesContents) {
            return { eligible: false,
                reason: `Mutates module-level state (${name})` };
        }
        if (binding.mutableBinding) {
            return { eligible: false,
                reason: `Reads module-level state (${name}) that can change between calls` };
        }
        if (binding.objectLike && binding.exportedByRef && !binding.frozenDeep) {
            // A const object exported by reference can be mutated by any
            // importer after load, so a result read from it is not
            // determined by the function's inputs alone.
            return { eligible: false,
                reason: `Reads a module-level object exported by reference that importers can change (${name})` };
        }
        // Reading a const binding is reading part of the module's fixed
        // definition (a frozen table behaves the same way) — eligible.
    }
    // 2b. Mutating the receiver through `this`: a method's result can
    // depend on, and change, state that is not one of its arguments.
    // Direct writes, Object.assign(this, ...), and writes through a
    // local alias of this (const s = this; s.x = 1) all count.
    const thisSeeds = ["this", ...collectLocalAliases(viewSlice, ["this"])];
    if (mutatesTarget("this") || mutatesViaAliases(["this"]) ||
        mutatesViaWith(thisSeeds) || mutatesViaLocalCall(thisSeeds)) {
        return { eligible: false,
            reason: "Mutates the object it is called on (this), which is not one of its arguments" };
    }
    // 3. Mutating an input argument (extension (b) in the header).
    // The member path may have any number of steps (obj.a.b = 1,
    // obj.list.push(1)); a local alias of the argument
    // (const y = obj; y.x = 1), Object.assign(arg, ...),
    // Object.defineProperty(arg, ...) and Reflect.set(arg, ...)
    // mutate the caller's value just the same.
    for (const param of candidate.params) {
        const esc = escapeRegExp(param);
        const paramSeeds = [param, ...collectLocalAliases(viewSlice, [param])];
        if (mutatesTarget(esc) || mutatesViaAliases([param]) ||
            mutatesViaWith(paramSeeds) || mutatesViaLocalCall(paramSeeds)) {
            return { eligible: false,
                reason: `Mutates its input argument (${param})` };
        }
    }
    // 4. The extractor's classification (D5).
    const result = extractAssumptions(extractorSource);
    if (!result.testable) {
        return { eligible: false,
            reason: result.rejectionReason ?? "can't test this yet: unsupported construct" };
    }
    return { eligible: true, reason: null };
}
// Discover the named functions in one in-scope file's source.
// Returns { functions: [...], anonymousCallbacks: n } with functions
// in source order. Each function: { name, file, line, exported,
// eligible, reason (ineligible only), kind }. The line (1-based, of
// the function's definition) distinguishes same-named functions in
// one file — for example the many same-named methods D4 lists per
// occurrence. With { includeSource: true } each entry also carries
// `source`: the function's own source in extractor form (see
// extractorSourceFor), which is what the scan runs. Callers
// that do not ask for it get the shape above, unchanged.
export function discoverInSource(path, source, options = {}) {
    const view = buildCodeView(source);
    const depths = braceDepths(view);
    const candidates = collectCandidates(source, view, depths);
    const ranges = candidates.map((c) => ({ start: c.sliceStart, end: c.sliceEnd }));
    const bindings = moduleBindings(view, depths, ranges);
    const exported = exportedNames(view);
    for (const candidate of candidates) {
        if (candidate.exportedHint)
            exported.add(candidate.name);
    }
    // Exported by reference: directly exported bindings, plus any
    // binding reachable as a data property of an exported object
    // (transitively) or through an exported alias — an importer can
    // reach those references just the same. Inline export objects
    // (module.exports = { wrapper: { table } }) expose their nested
    // data-property values too.
    const reachable = new Set(exported);
    const seedExportValue = (valueStart) => {
        for (const id of exposedIdentifiers(exportValueText(view, valueStart))) {
            reachable.add(id);
        }
    };
    // module.exports = <value>: an object or array literal, a bare
    // name, or a member path — whatever it exposes is reachable.
    for (const match of view.matchAll(/\bmodule\s*\.\s*exports\s*=\s*/g)) {
        seedExportValue(match.index + match[0].length);
    }
    // exports.<name> = <value> / module.exports.<name> = <value>: the
    // assigned value is what importers reach, whatever the property
    // is called — seeding only the property name misses a binding
    // exported under a different name (exports.tbl = table).
    for (const match of view.matchAll(new RegExp(`\\b(?:module\\s*\\.\\s*)?exports\\s*\\.\\s*${IDENT}\\s*=\\s*`, "g"))) {
        seedExportValue(match.index + match[0].length);
    }
    // export const/let/var <name> = <value>: the binding itself is
    // exported, and the references its value exposes with it.
    for (const match of view.matchAll(new RegExp(`\\bexport\\s+(?:const|let|var)\\s+(${IDENT})\\s*=\\s*`, "g"))) {
        reachable.add(match[1]);
        seedExportValue(match.index + match[0].length);
    }
    // export default <value>
    for (const match of view.matchAll(/\bexport\s+default\s+/g)) {
        seedExportValue(match.index + match[0].length);
    }
    let grewReachable = true;
    while (grewReachable) {
        grewReachable = false;
        for (const name of [...reachable]) {
            const binding = bindings.get(name);
            if (!binding)
                continue;
            const exposed = exposedIdentifiers(bindingValueText(view, binding));
            if (binding.aliasOf)
                exposed.add(binding.aliasOf);
            for (const id of exposed) {
                if (!reachable.has(id)) {
                    reachable.add(id);
                    grewReachable = true;
                }
            }
        }
    }
    for (const [name, binding] of bindings) {
        if (reachable.has(name))
            binding.exportedByRef = true;
    }
    const functions = candidates.map((candidate) => {
        const verdict = classifyFunction(source, view, candidate, bindings);
        return {
            name: candidate.name,
            file: path,
            line: source.slice(0, candidate.start).split("\n").length,
            exported: exported.has(candidate.name),
            eligible: verdict.eligible,
            ...(verdict.eligible ? {} : { reason: verdict.reason }),
            kind: candidate.kind,
            ...(options.includeSource ? { source: extractorSourceFor(source, candidate) } : {}),
        };
    });
    return { functions, anonymousCallbacks: countAnonymous(view, candidates) };
}
// ---------------------------------------------------------------------------
// Whole-tree discovery
// ---------------------------------------------------------------------------
// files: [{ path, source }] for every file in the tree (any type).
// Paths are visited in lexicographic order (D1). Returns the full
// accounting the criteria require (§3.3 / §4.3):
//   filesWalked   — files visited, capped at MAX_FILES_WALKED
//   filesScanned  — in-scope files searched for functions
//   filesSkipped  — [{ path, category }] for every skipped file
//   filesNotWalked— count beyond the walk bound
//   functions     — every discovered function, in walk order
//   eligible / ineligible — the split of `functions`
//   anonymousCallbacks — per-file counts, summed
//   reconciliation — the §3.3 identities, checked, not assumed
export function discoverInTree(files, options = {}) {
    const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const walked = sorted.slice(0, MAX_FILES_WALKED);
    const filesNotWalked = sorted.length - walked.length;
    const functions = [];
    const filesSkipped = [];
    const anonymousByFile = {};
    let filesScanned = 0;
    for (const file of walked) {
        const classification = classifyPath(file.path);
        if (!classification.inScope) {
            filesSkipped.push({ path: file.path, category: classification.category });
            continue;
        }
        filesScanned += 1;
        const found = discoverInSource(file.path, file.source, options);
        functions.push(...found.functions);
        if (found.anonymousCallbacks > 0)
            anonymousByFile[file.path] = found.anonymousCallbacks;
    }
    const eligible = functions.filter((f) => f.eligible);
    const ineligible = functions.filter((f) => !f.eligible);
    const anonymousCallbacks = Object.values(anonymousByFile).reduce((a, b) => a + b, 0);
    const skippedByCategory = {};
    for (const skipped of filesSkipped) {
        skippedByCategory[skipped.category] = (skippedByCategory[skipped.category] ?? 0) + 1;
    }
    const reconciliation = {
        filesReconcile: walked.length === filesScanned + filesSkipped.length,
        functionsReconcile: functions.length === eligible.length + ineligible.length,
        everyIneligibleHasReason: ineligible.every((f) => typeof f.reason === "string" && f.reason.length > 0),
    };
    reconciliation.ok = reconciliation.filesReconcile &&
        reconciliation.functionsReconcile && reconciliation.everyIneligibleHasReason;
    return {
        filesWalked: walked.length,
        filesScanned,
        filesSkipped,
        skippedByCategory,
        filesNotWalked,
        functions,
        eligible,
        ineligible,
        anonymousByFile,
        anonymousCallbacks,
        reconciliation,
    };
}
