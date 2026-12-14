// Tree-sitter front end for Java: the Java grammar wired beside
// the JavaScript and Python ones (src/parser/parse.js,
// src/parser/python.js), for the Java language adapter's stages.
//
// Java is the first compiled language in the v1 scope: it does
// not strip to JavaScript the way TypeScript does, and it is not
// run by a shim the way Python will be, so its stages read the
// Java parse tree directly. This module is the one place that
// parse happens:
//
//   - parseJava(source): one Java compilation unit (a whole
//     file) to a tree. Discovery parses files with this.
//   - parseJavaMethod(source): one method declaration's own
//     source to a tree. A method only parses inside a type body,
//     so the source is wrapped in a synthetic class for parsing;
//     the purity screen and the parse-error policy below, whose
//     unit is a single method's source (the slice discovery cuts
//     from a file), parse through this.
//   - stripJavaComments(source): the source with each comment
//     replaced by a single space and everything else copied
//     exactly as written, the comment-normalised view the purity
//     screen's contract is stated over (src/runner/purity.js
//     states the same contract for JavaScript). The parse decides
//     what is a comment: a "//" inside a string literal is part
//     of that literal, never a comment node.
//   - functionParseErrorJava(source): the parse-error policy for
//     a single method's source, shared with JavaScript and
//     Python: a method whose subtree contains an ERROR node is
//     turned away with a reason, never extracted from.
//
// The grammar package is tree-sitter-java at 0.23.5, the latest
// published release, which declares a peer range of tree-sitter
// ^0.21.1 while this repo runs tree-sitter 0.25: the same
// position tree-sitter-typescript 0.23.2 is in, resolved by the
// committed .npmrc's legacy peer resolution. The grammar loads
// and parses under the 0.25 runtime; the suite proves it (see
// test/java.test.js).

import Parser from "tree-sitter";
import Java from "tree-sitter-java";
import { PARSE_ERROR_REASON, subtreeHasError } from "./parse.js";

let sharedParser: Parser | null = null;

function getParser(): Parser {
  if (sharedParser === null) {
    sharedParser = new Parser();
    sharedParser.setLanguage(Java as any);
  }
  return sharedParser;
}

// Parse one Java compilation unit and return the tree-sitter
// tree. The caller owns nothing to release in the binding version
// in use; trees are garbage-collected with their nodes.
export function parseJava(source: string): Parser.Tree {
  return getParser().parse(source);
}

// The synthetic class a single method's source is wrapped in for
// parsing: a method declaration has no parse outside a type body,
// and the wrapper contributes no constructs of its own.
const METHOD_WRAPPER_PREFIX = "class BlindMergeMethodWrapper {\n";
const METHOD_WRAPPER_SUFFIX = "\n}\n";

// Parse one method declaration's source, wrapped in a synthetic
// class body, and return the tree-sitter tree.
export function parseJavaMethod(source: string): Parser.Tree {
  return getParser().parse(METHOD_WRAPPER_PREFIX + source + METHOD_WRAPPER_SUFFIX);
}

// Every descendant of `node` (including itself), in source order.
export function walkJava(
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

// The first method declaration in a parsed source, in source
// order, or null when the source holds no method at all.
// Constructors are not methods: a constructor_declaration is a
// different node, creates an object rather than computing a
// value from its arguments, and is never a candidate.
export function firstFunctionNodeJava(root: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let result: Parser.SyntaxNode | null = null;
  walkJava(root, (current) => {
    if (result === null && current.type === "method_declaration") {
      result = current;
    }
  });
  return result;
}

// The plain-language reason a single Java method's source is
// turned away under the parse-error policy, or null when its
// method parses cleanly (or no method is present, which other
// layers report in their own terms). Mirrors functionParseError
// for JavaScript and functionParseErrorPython, including the
// error-recovery case: no method node at all in a source the
// parser flagged means recovery swallowed the method, so the
// source is turned away rather than read as clean. The source is
// one method declaration, parsed through parseJavaMethod.
export function functionParseErrorJava(source: string): string | null {
  if (typeof source !== "string" || source.trim() === "") return null;
  const tree = parseJavaMethod(source);
  const fn = firstFunctionNodeJava(tree.rootNode);
  if (fn === null) {
    return tree.rootNode.hasError ? PARSE_ERROR_REASON : null;
  }
  return subtreeHasError(fn) ? PARSE_ERROR_REASON : null;
}

// The comment-normalised view of a Java source: each comment
// (line or block) replaced by a single space, everything else
// copied exactly as written. Built from the parse tree, so
// comment-like text inside a string literal is part of that
// literal's node, never a comment node, and is left exactly as
// written.
export function stripJavaComments(source: string): string {
  const tree = parseJava(source);
  const ranges: Array<[number, number]> = [];
  walkJava(tree.rootNode, (node) => {
    if (node.type === "line_comment" || node.type === "block_comment") {
      ranges.push([node.startIndex, node.endIndex]);
    }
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
