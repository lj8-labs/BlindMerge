// Tree-sitter front end for the engine: the one place JavaScript
// source is parsed into a tree.
//
// Until this module, three parts of the engine each carried their
// own hand-written scanner over the source text: discovery
// (src/discovery/codeview.js), the extractor (a private copy inside
// src/extractor/extract.js) and the purity screen (a comment
// scanner inside src/runner/purity.js). All three encoded the same
// JavaScript lexical rules (comments, string contents, template
// text, the regex-versus-division call) and could drift apart.
// They now share the views built here from a single real parse:
//
//   - buildCodeView(source): the source with comments, string
//     contents, template text and regex pattern contents blanked
//     out (spaces), while offsets, newlines and template
//     interpolations are preserved. Construct searches run against
//     this view, so text inside a literal or a comment is never
//     read as code.
//   - stripComments(source): the source with each comment replaced
//     by a single space and everything else copied exactly as
//     written. The purity screen matches its rules against this
//     view, so a comment cannot hide a screened construct.
//
// Parse-error policy (from the universal language support
// investigation): tree-sitter is error-tolerant and produces a
// tree with ERROR nodes for code it cannot parse. A function whose
// subtree contains an ERROR node is turned away with a reason,
// never extracted from. functionParseError implements that check
// for a single function's source; discovery and the extractor both
// apply it.
//
// This module is JavaScript only. The grammar wiring for other
// languages, the port of the extractor's rules to tree queries and
// the language adapter interface are later cards; nothing here
// names a second language.

import Parser from "tree-sitter";
import JavaScript from "tree-sitter-javascript";

let sharedParser: Parser | null = null;

function getParser(): Parser {
  if (sharedParser === null) {
    sharedParser = new Parser();
    sharedParser.setLanguage(JavaScript as any);
  }
  return sharedParser;
}

// Parse one JavaScript source text and return the tree-sitter tree.
// The caller owns nothing to release in the binding version in use;
// trees are garbage-collected with their nodes.
export function parseJavaScript(source: string): Parser.Tree {
  return getParser().parse(source);
}

// Every descendant of `node` (including itself), in source order.
function walk(node: Parser.SyntaxNode, visit: (node: Parser.SyntaxNode) => void): void {
  const stack: Parser.SyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    visit(current);
    for (let i = current.childCount - 1; i >= 0; i -= 1) {
      stack.push(current.child(i)!);
    }
  }
}

// True when the subtree rooted at `node` contains an ERROR node.
export function subtreeHasError(node: Parser.SyntaxNode): boolean {
  let found = false;
  walk(node, (current) => {
    if (current.type === "ERROR" || current.isMissing) found = true;
  });
  return found;
}

// Node types that are a function in the JavaScript grammar.
const FUNCTION_NODE_TYPES = new Set([
  "function_declaration",
  "generator_function_declaration",
  "function_expression",
  "generator_function_expression",
  "arrow_function",
  "method_definition",
]);

// The first function node in a parsed source, in source order, or
// null when the source holds no function at all.
export function firstFunctionNode(root: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let result: Parser.SyntaxNode | null = null;
  walk(root, (current) => {
    if (result === null && FUNCTION_NODE_TYPES.has(current.type)) {
      result = current;
    }
  });
  return result;
}

// The plain-language reason a single function's source is turned
// away under the parse-error policy, or null when its function
// parses cleanly (or no function is present, which other layers
// report in their own terms).
export const PARSE_ERROR_REASON =
  "It contains code that could not be parsed cleanly, so it was turned away rather than guessed at.";

export function functionParseError(source: string): string | null {
  if (typeof source !== "string" || source.trim() === "") return null;
  const tree = parseJavaScript(source);
  const fn = firstFunctionNode(tree.rootNode);
  if (fn === null) {
    // No function node at all: when the parse also carries an error,
    // error recovery swallowed the function into an ERROR node, so
    // the source is turned away rather than read as clean. A clean
    // parse with no function is some other layer's shape problem.
    return tree.rootNode.hasError ? PARSE_ERROR_REASON : null;
  }
  return subtreeHasError(fn) ? PARSE_ERROR_REASON : null;
}

// The code view of a source: comments, string contents, template
// text and regex pattern contents blanked to spaces, with offsets
// and newlines preserved and template interpolations kept as code.
// Built from the parse tree: the grammar decides what is literal
// text, so no lexical guessing remains in the engine.
export function buildCodeView(source: string): string {
  const chars = source.split("");
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k += 1) {
      if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = " ";
    }
  };
  const tree = parseJavaScript(source);
  walk(tree.rootNode, (node) => {
    if (
      node.type === "comment" ||
      node.type === "string_fragment" ||
      node.type === "regex_pattern"
    ) {
      blank(node.startIndex, node.endIndex);
    }
  });
  return chars.join("");
}

// The comment-normalised view of a source: each comment replaced by
// a single space, everything else copied exactly as written
// (including string, template and regex contents, and the line
// terminator that ends a line comment, which sits outside the
// comment node's range). Built from the parse tree, so comment-like
// text inside a literal is never treated as a comment.
export function stripComments(source: string): string {
  const tree = parseJavaScript(source);
  const ranges: Array<[number, number]> = [];
  walk(tree.rootNode, (node) => {
    if (node.type === "comment") ranges.push([node.startIndex, node.endIndex]);
  });
  if (ranges.length === 0) return source;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start < cursor) continue;
    out += source.slice(cursor, start) + " ";
    cursor = end;
  }
  out += source.slice(cursor);
  return out;
}
