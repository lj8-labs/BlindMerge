// Tree-sitter front end for C#: the C# grammar wired beside the
// JavaScript, Python and Java ones (src/parser/parse.js,
// src/parser/python.js, src/parser/java.js), for the C# language
// adapter's stages.
//
// C# is the second compiled language in the v1 scope: it does
// not strip to JavaScript the way TypeScript does, and it is not
// run by a shim the way Python is, so its stages read the C#
// parse tree directly. This module is the one place that parse
// happens:
//
//   - parseCSharp(source): one C# compilation unit (a whole
//     file) to a tree. Discovery parses files with this.
//   - parseCSharpMethod(source): one method declaration's own
//     source to a tree. A method only parses inside a type body,
//     so the source is wrapped in a synthetic class for parsing;
//     the purity screen and the parse-error policy below, whose
//     unit is a single method's source (the slice discovery cuts
//     from a file), parse through this.
//   - stripCSharpComments(source): the source with each comment
//     replaced by a single space and everything else copied
//     exactly as written, the comment-normalised view the purity
//     screen's contract is stated over (src/runner/purity.js
//     states the same contract for JavaScript). The parse decides
//     what is a comment: a "//" inside a string literal is part
//     of that literal, never a comment node.
//   - functionParseErrorCSharp(source): the parse-error policy
//     for a single method's source, shared with JavaScript,
//     Python and Java: a method whose subtree contains an ERROR
//     node is turned away with a reason, never extracted from.
//
// The grammar package is tree-sitter-c-sharp at 0.24.0, whose
// declared peer range (tree-sitter ^0.25.0) the runtime in this
// repo satisfies, so a strict install resolves it with no legacy
// peer handling; the suite proves the grammar loads and parses
// under the installed runtime (see test/csharp.test.js). The
// import names the package's bindings entry directly rather than
// the package root: the package is published as an ES module
// whose "types" entry names the bindings/node directory, which
// does not resolve to its index.d.ts under this repo's NodeNext
// compiler settings (the other grammar packages are CommonJS,
// where the same entry shape resolves), while the direct path
// resolves both at runtime and for the compiler.

import Parser from "tree-sitter";
import CSharp from "tree-sitter-c-sharp/bindings/node/index.js";
import { PARSE_ERROR_REASON, subtreeHasError } from "./parse.js";

let sharedParser: Parser | null = null;

function getParser(): Parser {
  if (sharedParser === null) {
    sharedParser = new Parser();
    sharedParser.setLanguage(CSharp as any);
  }
  return sharedParser;
}

// Parse one C# compilation unit and return the tree-sitter tree.
// The caller owns nothing to release in the binding version in
// use; trees are garbage-collected with their nodes.
export function parseCSharp(source: string): Parser.Tree {
  return getParser().parse(source);
}

// The synthetic class a single method's source is wrapped in for
// parsing: a method declaration has no parse outside a type body,
// and the wrapper contributes no constructs of its own.
const METHOD_WRAPPER_PREFIX = "class BlindMergeMethodWrapper {\n";
const METHOD_WRAPPER_SUFFIX = "\n}\n";

// Parse one method declaration's source, wrapped in a synthetic
// class body, and return the tree-sitter tree.
export function parseCSharpMethod(source: string): Parser.Tree {
  return getParser().parse(METHOD_WRAPPER_PREFIX + source + METHOD_WRAPPER_SUFFIX);
}

// Every descendant of `node` (including itself), in source order.
export function walkCSharp(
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
// value from its arguments, and is never a candidate. Local
// functions (local_function_statement) are not methods either:
// they are definitions inside a method body, callable only from
// that body, and the harness card owns whether the engine can
// call one at all.
export function firstFunctionNodeCSharp(root: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let result: Parser.SyntaxNode | null = null;
  walkCSharp(root, (current) => {
    if (result === null && current.type === "method_declaration") {
      result = current;
    }
  });
  return result;
}

// The plain-language reason a single C# method's source is
// turned away under the parse-error policy, or null when its
// method parses cleanly (or no method is present, which other
// layers report in their own terms). Mirrors functionParseError
// for JavaScript, functionParseErrorPython and
// functionParseErrorJava, including the error-recovery case: no
// method node at all in a source the parser flagged means
// recovery swallowed the method, so the source is turned away
// rather than read as clean. The source is one method
// declaration, parsed through parseCSharpMethod.
export function functionParseErrorCSharp(source: string): string | null {
  if (typeof source !== "string" || source.trim() === "") return null;
  const tree = parseCSharpMethod(source);
  const fn = firstFunctionNodeCSharp(tree.rootNode);
  if (fn === null) {
    return tree.rootNode.hasError ? PARSE_ERROR_REASON : null;
  }
  // The C# grammar also reports a missing token (a missing
  // operand, say) as a zero-width node of the expected type
  // rather than an ERROR node, and the binding marks that node
  // only through hasError, not isMissing; the node's own
  // hasError is checked beside the shared subtree walk so both
  // shapes are turned away.
  return subtreeHasError(fn) || fn.hasError ? PARSE_ERROR_REASON : null;
}

// The comment-normalised view of a C# source: each comment (line
// or block; the C# grammar reports both as comment nodes)
// replaced by a single space, everything else copied exactly as
// written. Built from the parse tree, so comment-like text inside
// a string literal is part of that literal's node, never a
// comment node, and is left exactly as written.
export function stripCSharpComments(source: string): string {
  const tree = parseCSharp(source);
  const ranges: Array<[number, number]> = [];
  walkCSharp(tree.rootNode, (node) => {
    if (node.type === "comment") {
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
