// Tree-sitter front end for Python: the Python grammar wired
// beside the JavaScript one (src/parser/parse.js), for the Python
// language adapter's stages.
//
// Python is the first shim language (see the universal language
// support investigation): it does not strip to JavaScript the way
// TypeScript does, so its stages read the Python parse tree
// directly. This module is the one place that parse happens:
//
//   - parsePython(source): one Python source text to a tree.
//   - stripPythonComments(source): the source with each comment
//     replaced by a single space and everything else copied
//     exactly as written, the comment-normalised view the purity
//     screen's contract is stated over (src/runner/purity.js
//     states the same contract for JavaScript). The parse decides
//     what is a comment: a "#" inside a string literal is part of
//     that literal, never a comment node, so it can neither start
//     a comment that swallows the code after it nor be mangled
//     into a new construct.
//   - functionParseErrorPython(source): the parse-error policy
//     for a single function's source, shared with JavaScript: a
//     function whose subtree contains an ERROR node is turned
//     away with a reason, never extracted from.
//
// The grammar package is tree-sitter-python at the version the
// tree-sitter runtime in this repo carries (0.25), whose peer
// range the runtime satisfies, so a strict install resolves it
// with no legacy peer handling.

import Parser from "tree-sitter";
import Python from "tree-sitter-python";
import { PARSE_ERROR_REASON, subtreeHasError } from "./parse.js";

let sharedParser: Parser | null = null;

function getParser(): Parser {
  if (sharedParser === null) {
    sharedParser = new Parser();
    sharedParser.setLanguage(Python as any);
  }
  return sharedParser;
}

// Parse one Python source text and return the tree-sitter tree.
// The caller owns nothing to release in the binding version in
// use; trees are garbage-collected with their nodes.
export function parsePython(source: string): Parser.Tree {
  return getParser().parse(source);
}

// Every descendant of `node` (including itself), in source order.
export function walkPython(
  node: Parser.SyntaxNode,
  visit: (node: Parser.SyntaxNode) => void,
): void {
  const stack: Parser.SyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    visit(current);
    for (let i = current.childCount - 1; i >= 0; i -= 1) {
      stack.push(current.child(i)!);
    }
  }
}

// Node types that are a function in the Python grammar: a def
// (which also covers methods and nested defs) and a lambda. The
// lambda keyword token also reports its type as "lambda" in this
// grammar version, so a lambda counts only when it carries its
// parameters field, which the keyword token does not.
function isFunctionNode(node: Parser.SyntaxNode): boolean {
  if (node.type === "function_definition") return true;
  if (node.type === "lambda") return node.childForFieldName("parameters") !== null;
  return false;
}

// The first function node in a parsed source, in source order, or
// null when the source holds no function at all. A decorated def
// is found through its decorated_definition wrapper, which is not
// itself a function node.
export function firstFunctionNodePython(root: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let result: Parser.SyntaxNode | null = null;
  walkPython(root, (current) => {
    if (result === null && isFunctionNode(current)) {
      result = current;
    }
  });
  return result;
}

// The plain-language reason a single Python function's source is
// turned away under the parse-error policy, or null when its
// function parses cleanly (or no function is present, which other
// layers report in their own terms). Mirrors functionParseError
// for JavaScript, including the error-recovery case: no function
// node at all in a source the parser flagged means recovery
// swallowed the function, so the source is turned away rather
// than read as clean.
export function functionParseErrorPython(source: string): string | null {
  if (typeof source !== "string" || source.trim() === "") return null;
  const tree = parsePython(source);
  const fn = firstFunctionNodePython(tree.rootNode);
  if (fn === null) {
    return tree.rootNode.hasError ? PARSE_ERROR_REASON : null;
  }
  return subtreeHasError(fn) ? PARSE_ERROR_REASON : null;
}

// The comment-normalised view of a Python source: each comment
// replaced by a single space, everything else copied exactly as
// written. Built from the parse tree, so comment-like text inside
// a string literal is part of that literal's node, never a
// comment node, and is left exactly as written.
export function stripPythonComments(source: string): string {
  const tree = parsePython(source);
  const ranges: Array<[number, number]> = [];
  walkPython(tree.rootNode, (node) => {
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
