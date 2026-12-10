// Code view for discovery: the source with comments, string contents,
// template text and regex literal contents blanked out (spaces), while
// offsets, newlines and template interpolations are preserved. Every
// construct search in discovery runs against this view, so text inside
// a literal or a comment is never read as code — the same policy the
// extractor (src/extractor/extract.js) and the purity screen use.
//
// The regex-versus-division call follows the cautious direction used by
// the purity screen: a slash is read as a regex wherever a regex could
// start, so literal text is blanked rather than code.
const REGEX_PREFIX_KEYWORDS = new Set([
    "return", "typeof", "instanceof", "in", "of", "new", "delete",
    "void", "case", "do", "else", "yield", "await", "throw",
]);
export function buildCodeView(source) {
    const chars = source.split("");
    const blank = (from, to) => {
        for (let k = from; k < to; k += 1) {
            if (chars[k] !== "\n" && chars[k] !== "\r")
                chars[k] = " ";
        }
    };
    let i = 0;
    const n = source.length;
    let lastChar = "";
    let lastWord = "";
    const note = (ch) => {
        if (/[A-Za-z_$]/.test(ch)) {
            lastWord += ch;
            lastChar = ch;
        }
        else if (/[\w$]/.test(ch)) {
            lastWord = "";
            lastChar = ch;
        }
        else if (!/\s/.test(ch)) {
            lastWord = "";
            lastChar = ch;
        }
    };
    const regexCanStart = () => {
        if (lastWord !== "")
            return REGEX_PREFIX_KEYWORDS.has(lastWord);
        if (lastChar === "")
            return true;
        // After a value (identifier handled above, number, string/template
        // close, ")", "]", "}") a slash divides; anywhere else it can open
        // a regex.
        return !"0123456789'\"`)]}".includes(lastChar);
    };
    while (i < n) {
        const ch = source[i];
        const next = i + 1 < n ? source[i + 1] : "";
        if (ch === "/" && next === "/") {
            let j = i;
            while (j < n && source[j] !== "\n" && source[j] !== "\r" &&
                source[j] !== "\u2028" && source[j] !== "\u2029")
                j += 1;
            blank(i, j);
            i = j;
            continue;
        }
        if (ch === "/" && next === "*") {
            let j = i + 2;
            while (j < n && !(source[j] === "*" && source[j + 1] === "/"))
                j += 1;
            j = Math.min(n, j + 2);
            blank(i, j);
            i = j;
            continue;
        }
        if (ch === "'" || ch === '"') {
            let j = i + 1;
            while (j < n) {
                if (source[j] === "\\") {
                    j += 2;
                    continue;
                }
                if (source[j] === ch || source[j] === "\n") {
                    j += 1;
                    break;
                }
                j += 1;
            }
            blank(i + 1, Math.max(i + 1, j - 1));
            lastChar = ch;
            lastWord = "";
            i = j;
            continue;
        }
        if (ch === "`") {
            // Template literal: blank the text, keep ${ } interpolations as
            // code (recursively, by scanning them with this same loop state).
            let j = i + 1;
            let textStart = j;
            while (j < n) {
                if (source[j] === "\\") {
                    j += 2;
                    continue;
                }
                if (source[j] === "`") {
                    blank(textStart, j);
                    j += 1;
                    break;
                }
                if (source[j] === "$" && source[j + 1] === "{") {
                    blank(textStart, j);
                    // Find the interpolation's closing brace, honouring nesting.
                    let depth = 1;
                    let k = j + 2;
                    while (k < n && depth > 0) {
                        if (source[k] === "{")
                            depth += 1;
                        else if (source[k] === "}")
                            depth -= 1;
                        k += 1;
                    }
                    j = k;
                    textStart = j;
                    continue;
                }
                j += 1;
            }
            lastChar = "`";
            lastWord = "";
            i = j;
            continue;
        }
        if (ch === "/" && regexCanStart()) {
            let j = i + 1;
            let inClass = false;
            while (j < n) {
                if (source[j] === "\\") {
                    j += 2;
                    continue;
                }
                if (source[j] === "[")
                    inClass = true;
                else if (source[j] === "]")
                    inClass = false;
                else if (source[j] === "/" && !inClass) {
                    j += 1;
                    break;
                }
                else if (source[j] === "\n")
                    break;
                j += 1;
            }
            blank(i + 1, Math.max(i + 1, j - 1));
            lastChar = "/";
            lastWord = "";
            i = j;
            continue;
        }
        note(ch);
        i += 1;
    }
    return chars.join("");
}
// Brace depth before each offset of the view (depth of the "{" stack
// that offset sits inside). Computed once per file.
export function braceDepths(view) {
    const depths = new Int32Array(view.length + 1);
    let depth = 0;
    for (let i = 0; i < view.length; i += 1) {
        depths[i] = depth;
        if (view[i] === "{")
            depth += 1;
        else if (view[i] === "}")
            depth -= 1;
    }
    depths[view.length] = depth;
    return depths;
}
// Index of the "}" matching the "{" at openIdx in the view, or -1.
export function matchBrace(view, openIdx) {
    let depth = 0;
    for (let i = openIdx; i < view.length; i += 1) {
        if (view[i] === "{")
            depth += 1;
        else if (view[i] === "}") {
            depth -= 1;
            if (depth === 0)
                return i;
        }
    }
    return -1;
}
// Index of the ")" matching the "(" at openIdx in the view, or -1.
export function matchParen(view, openIdx) {
    let depth = 0;
    for (let i = openIdx; i < view.length; i += 1) {
        if (view[i] === "(")
            depth += 1;
        else if (view[i] === ")") {
            depth -= 1;
            if (depth === 0)
                return i;
        }
    }
    return -1;
}
