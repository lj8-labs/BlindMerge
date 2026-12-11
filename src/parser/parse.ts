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
// languages and the language adapter interface are later cards;
// nothing here names a second language. The extractor's rules are
// being ported to the tree queries below (collectConstructs): most
// rules read their constructs from the tree now, and the remaining
// statement- and pattern-shaped families follow in the second half
// of that port.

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

// ---------------------------------------------------------------------------
// Tree queries: the constructs the extractor's rules fire on.
//
// collectConstructs parses a source once and lists, in source
// order, the call, binary, member, assignment and number constructs
// in it, each described by plain data read from the parse tree:
// the callee's object and name for a call, the operator and operand
// shapes for a binary expression, and so on. Texts are slices of
// the code view (literal contents blanked, offsets preserved), so
// a construct found here sits at the same position the view-based
// checks always used. The extractor's rules read these lists
// instead of pattern-matching the body text themselves: the
// grammar decides what is a call, what is an operand and where an
// expression ends, so text that merely looks like a construct (a
// method name inside a longer expression, a "/" that is not a
// division) is never read as one.
// ---------------------------------------------------------------------------

export interface CallConstruct {
  // Absolute start of the call (its callee) in the source.
  startIndex: number;
  // Absolute start of the callee's name (the property for a method
  // call, the identifier for a plain call).
  calleeNameIndex: number;
  // Absolute index of the "(" that opens the argument list.
  openParenIndex: number;
  // Code-view text of the callee's object, for a method call
  // (JSON for JSON.parse, the receiver for x.sort); null for a
  // plain identifier call.
  calleeObject: string | null;
  // Node type of the callee's object; null for a plain call.
  calleeObjectType: string | null;
  // The callee's name: the property for a method call, the
  // identifier for a plain call; null for other callee shapes.
  calleeName: string | null;
  argCount: number;
  argTypes: string[];
  // Code-view text of each argument.
  argTexts: string[];
  // Absolute start of each argument.
  argStartIndices: number[];
  // Per argument, when the argument is itself a call: its callee's
  // object and name; otherwise null.
  argCalleeObjects: Array<string | null>;
  argCalleeNames: Array<string | null>;
  // Per argument, when the argument is a binary expression: its
  // operator and the code-view texts and node types of its two
  // operands; otherwise null.
  argOperators: Array<string | null>;
  argLeftTexts: Array<string | null>;
  argRightTexts: Array<string | null>;
  argLeftTypes: Array<string | null>;
  argRightTypes: Array<string | null>;
  // The construct's parent: its node type; the property when the
  // parent is a member expression reading this call (the "length"
  // of split(...).length); the operator and the other operand's
  // text when the parent is a binary expression (the "+ 1" of
  // getMonth() + 1), with parentSide saying which side this call
  // sits on.
  parentType: string | null;
  parentProperty: string | null;
  parentOperator: string | null;
  parentSiblingText: string | null;
  parentSide: string | null;
}

export interface BinaryConstruct {
  // Absolute start of the left operand in the source.
  startIndex: number;
  // Absolute index of the operator token.
  operatorIndex: number;
  operator: string;
  leftType: string;
  rightType: string;
  // Code-view texts of the two operands.
  leftText: string;
  rightText: string;
  // When the left operand is itself a binary expression: its
  // operator and its right operand's text (the "% 4" inside
  // "% 4 === 0"). When it is a call: its callee and argument texts.
  // When it is a member or subscript read: its object's text.
  leftOperator: string | null;
  leftRightText: string | null;
  leftCalleeObject: string | null;
  leftCalleeName: string | null;
  leftArgTexts: string[] | null;
  leftObjectText: string | null;
  // The mirror shapes for the right operand.
  rightOperator: string | null;
  rightLeftText: string | null;
  rightCalleeObject: string | null;
  rightCalleeName: string | null;
  rightObjectText: string | null;
}

export interface MemberConstruct {
  startIndex: number;
  // Code-view text of the object the property is read from.
  objectText: string;
  property: string;
}

export interface AssignmentConstruct {
  startIndex: number;
  operator: string;
}

export interface NumberConstruct {
  startIndex: number;
  text: string;
}

export interface TreeConstructs {
  calls: CallConstruct[];
  binaries: BinaryConstruct[];
  members: MemberConstruct[];
  assignments: AssignmentConstruct[];
  numbers: NumberConstruct[];
}

// The callee of a call's function node: for a member call, the
// object's view text and node type and the property name; for a
// plain identifier call, the name alone; anything else (a call
// result called again, a parenthesised callee) has no name here.
function calleeOf(
  view: string,
  fnNode: Parser.SyntaxNode,
): { object: string | null; objectType: string | null; name: string | null; nameIndex: number } {
  if (fnNode.type === "member_expression") {
    const objectNode = fnNode.childForFieldName("object");
    const propertyNode = fnNode.childForFieldName("property");
    return {
      object: objectNode ? view.slice(objectNode.startIndex, objectNode.endIndex).trim() : null,
      objectType: objectNode ? objectNode.type : null,
      name: propertyNode ? view.slice(propertyNode.startIndex, propertyNode.endIndex).trim() : null,
      nameIndex: propertyNode ? propertyNode.startIndex : fnNode.startIndex,
    };
  }
  if (fnNode.type === "identifier") {
    return {
      object: null,
      objectType: null,
      name: view.slice(fnNode.startIndex, fnNode.endIndex).trim(),
      nameIndex: fnNode.startIndex,
    };
  }
  return { object: null, objectType: null, name: null, nameIndex: fnNode.startIndex };
}

// The object text of a member or subscript read, or null.
function readObjectText(view: string, node: Parser.SyntaxNode): string | null {
  if (node.type !== "member_expression" && node.type !== "subscript_expression") return null;
  const objectNode = node.childForFieldName("object");
  return objectNode ? view.slice(objectNode.startIndex, objectNode.endIndex).trim() : null;
}

export function collectConstructs(source: string): TreeConstructs {
  const view = buildCodeView(source);
  const tree = parseJavaScript(source);
  const calls: CallConstruct[] = [];
  const binaries: BinaryConstruct[] = [];
  const members: MemberConstruct[] = [];
  const assignments: AssignmentConstruct[] = [];
  const numbers: NumberConstruct[] = [];
  const text = (node: Parser.SyntaxNode): string =>
    view.slice(node.startIndex, node.endIndex).trim();

  walk(tree.rootNode, (node) => {
    if (node.type === "call_expression") {
      const fnNode = node.childForFieldName("function");
      const argsNode = node.childForFieldName("arguments");
      if (!fnNode || !argsNode) return;
      const callee = calleeOf(view, fnNode);
      const argTypes: string[] = [];
      const argTexts: string[] = [];
      const argStartIndices: number[] = [];
      const argCalleeObjects: Array<string | null> = [];
      const argCalleeNames: Array<string | null> = [];
      const argOperators: Array<string | null> = [];
      const argLeftTexts: Array<string | null> = [];
      const argRightTexts: Array<string | null> = [];
      const argLeftTypes: Array<string | null> = [];
      const argRightTypes: Array<string | null> = [];
      for (let i = 0; i < argsNode.namedChildCount; i += 1) {
        const arg = argsNode.namedChild(i)!;
        argTypes.push(arg.type);
        argTexts.push(text(arg));
        argStartIndices.push(arg.startIndex);
        if (arg.type === "call_expression") {
          const argFn = arg.childForFieldName("function");
          const inner = argFn ? calleeOf(view, argFn) : { object: null, name: null };
          argCalleeObjects.push(inner.object);
          argCalleeNames.push(inner.name);
        } else {
          argCalleeObjects.push(null);
          argCalleeNames.push(null);
        }
        if (arg.type === "binary_expression") {
          const op = arg.childForFieldName("operator");
          const left = arg.childForFieldName("left");
          const right = arg.childForFieldName("right");
          argOperators.push(op ? op.text : null);
          argLeftTexts.push(left ? text(left) : null);
          argRightTexts.push(right ? text(right) : null);
          argLeftTypes.push(left ? left.type : null);
          argRightTypes.push(right ? right.type : null);
        } else {
          argOperators.push(null);
          argLeftTexts.push(null);
          argRightTexts.push(null);
          argLeftTypes.push(null);
          argRightTypes.push(null);
        }
      }
      let parentType: string | null = null;
      let parentProperty: string | null = null;
      let parentOperator: string | null = null;
      let parentSiblingText: string | null = null;
      let parentSide: string | null = null;
      const parent = node.parent;
      if (parent) {
        parentType = parent.type;
        if (parent.type === "member_expression") {
          const objectNode = parent.childForFieldName("object");
          const propertyNode = parent.childForFieldName("property");
          if (objectNode && propertyNode &&
              objectNode.startIndex === node.startIndex && objectNode.endIndex === node.endIndex) {
            parentProperty = text(propertyNode);
          }
        } else if (parent.type === "binary_expression") {
          const op = parent.childForFieldName("operator");
          const left = parent.childForFieldName("left");
          const right = parent.childForFieldName("right");
          parentOperator = op ? op.text : null;
          if (left && left.startIndex === node.startIndex && left.endIndex === node.endIndex) {
            parentSide = "left";
            parentSiblingText = right ? text(right) : null;
          } else if (right && right.startIndex === node.startIndex && right.endIndex === node.endIndex) {
            parentSide = "right";
            parentSiblingText = left ? text(left) : null;
          }
        }
      }
      calls.push({
        startIndex: node.startIndex,
        calleeNameIndex: callee.nameIndex,
        openParenIndex: argsNode.startIndex,
        calleeObject: callee.object,
        calleeObjectType: callee.objectType,
        calleeName: callee.name,
        argCount: argTypes.length,
        argTypes,
        argTexts,
        argStartIndices,
        argCalleeObjects,
        argCalleeNames,
        argOperators,
        argLeftTexts,
        argRightTexts,
        argLeftTypes,
        argRightTypes,
        parentType,
        parentProperty,
        parentOperator,
        parentSiblingText,
        parentSide,
      });
    } else if (node.type === "binary_expression") {
      const op = node.childForFieldName("operator");
      const left = node.childForFieldName("left");
      const right = node.childForFieldName("right");
      if (!op || !left || !right) return;
      let leftOperator: string | null = null;
      let leftRightText: string | null = null;
      let leftCalleeObject: string | null = null;
      let leftCalleeName: string | null = null;
      let leftArgTexts: string[] | null = null;
      if (left.type === "binary_expression") {
        const innerOp = left.childForFieldName("operator");
        const innerRight = left.childForFieldName("right");
        leftOperator = innerOp ? innerOp.text : null;
        leftRightText = innerRight ? text(innerRight) : null;
      } else if (left.type === "call_expression") {
        const leftFn = left.childForFieldName("function");
        const leftArgs = left.childForFieldName("arguments");
        if (leftFn) {
          const inner = calleeOf(view, leftFn);
          leftCalleeObject = inner.object;
          leftCalleeName = inner.name;
        }
        if (leftArgs) {
          leftArgTexts = [];
          for (let i = 0; i < leftArgs.namedChildCount; i += 1) {
            leftArgTexts.push(text(leftArgs.namedChild(i)!));
          }
        }
      }
      let rightOperator: string | null = null;
      let rightLeftText: string | null = null;
      let rightCalleeObject: string | null = null;
      let rightCalleeName: string | null = null;
      if (right.type === "binary_expression") {
        const innerOp = right.childForFieldName("operator");
        const innerLeft = right.childForFieldName("left");
        rightOperator = innerOp ? innerOp.text : null;
        rightLeftText = innerLeft ? text(innerLeft) : null;
      } else if (right.type === "call_expression") {
        const rightFn = right.childForFieldName("function");
        if (rightFn) {
          const inner = calleeOf(view, rightFn);
          rightCalleeObject = inner.object;
          rightCalleeName = inner.name;
        }
      }
      binaries.push({
        startIndex: node.startIndex,
        operatorIndex: op.startIndex,
        operator: op.text,
        leftType: left.type,
        rightType: right.type,
        leftText: text(left),
        rightText: text(right),
        leftOperator,
        leftRightText,
        leftCalleeObject,
        leftCalleeName,
        leftArgTexts,
        leftObjectText: readObjectText(view, left),
        rightOperator,
        rightLeftText,
        rightCalleeObject,
        rightCalleeName,
        rightObjectText: readObjectText(view, right),
      });
    } else if (node.type === "member_expression") {
      const objectNode = node.childForFieldName("object");
      const propertyNode = node.childForFieldName("property");
      if (!objectNode || !propertyNode) return;
      members.push({
        startIndex: node.startIndex,
        objectText: text(objectNode),
        property: text(propertyNode),
      });
    } else if (node.type === "assignment_expression") {
      const op = node.childForFieldName("operator");
      if (!op) return;
      assignments.push({ startIndex: node.startIndex, operator: op.text });
    } else if (node.type === "number") {
      numbers.push({ startIndex: node.startIndex, text: text(node) });
    }
  });

  const byStart = (a: { startIndex: number }, b: { startIndex: number }): number =>
    a.startIndex - b.startIndex;
  // Calls are ordered by where their callee's name sits, the order
  // the constructs appear in the text: a chained call's name comes
  // after the call it is chained on, even though the whole chain
  // starts at the same position.
  calls.sort((a, b) => a.calleeNameIndex - b.calleeNameIndex || byStart(a, b));
  binaries.sort((a, b) => byStart(a, b) || a.operatorIndex - b.operatorIndex);
  members.sort(byStart);
  assignments.sort(byStart);
  numbers.sort(byStart);
  return { calls, binaries, members, assignments, numbers };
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
