// Code view for discovery: the source with comments, string contents,
// template text and regex literal contents blanked out (spaces), while
// offsets, newlines and template interpolations are preserved. Every
// construct search in discovery runs against this view, so text inside
// a literal or a comment is never read as code — the same policy the
// extractor and the purity screen use.
//
// The view is built from the shared tree-sitter parse
// (src/parser/parse.js): the grammar decides what is literal text, so
// the regex-versus-division call and the comment and string forms are
// the parser's, not a hand-written scanner's. This module keeps the
// structural helpers that operate on the view (brace depth and
// matching), which read the blanked text, not the raw source.
import { buildCodeView as buildParseCodeView } from "../parser/parse.js";
export function buildCodeView(source) {
    return buildParseCodeView(source);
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
