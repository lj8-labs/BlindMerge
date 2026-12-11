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
let sharedParser = null;
function getParser() {
    if (sharedParser === null) {
        sharedParser = new Parser();
        sharedParser.setLanguage(JavaScript);
    }
    return sharedParser;
}
// Parse one JavaScript source text and return the tree-sitter tree.
// The caller owns nothing to release in the binding version in use;
// trees are garbage-collected with their nodes.
export function parseJavaScript(source) {
    return getParser().parse(source);
}
// Every descendant of `node` (including itself), in source order.
function walk(node, visit) {
    const stack = [node];
    while (stack.length > 0) {
        const current = stack.pop();
        visit(current);
        for (let i = current.childCount - 1; i >= 0; i -= 1) {
            stack.push(current.child(i));
        }
    }
}
// True when the subtree rooted at `node` contains an ERROR node.
export function subtreeHasError(node) {
    let found = false;
    walk(node, (current) => {
        if (current.type === "ERROR" || current.isMissing)
            found = true;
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
export function firstFunctionNode(root) {
    let result = null;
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
export const PARSE_ERROR_REASON = "It contains code that could not be parsed cleanly, so it was turned away rather than guessed at.";
export function functionParseError(source) {
    if (typeof source !== "string" || source.trim() === "")
        return null;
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
export function buildCodeView(source) {
    const chars = source.split("");
    const blank = (from, to) => {
        for (let k = from; k < to; k += 1) {
            if (chars[k] !== "\n" && chars[k] !== "\r")
                chars[k] = " ";
        }
    };
    const tree = parseJavaScript(source);
    walk(tree.rootNode, (node) => {
        if (node.type === "comment" ||
            node.type === "string_fragment" ||
            node.type === "regex_pattern") {
            blank(node.startIndex, node.endIndex);
        }
    });
    return chars.join("");
}
// The callee of a call's function node: for a member call, the
// object's view text and node type and the property name; for a
// plain identifier call, the name alone; anything else (a call
// result called again, a parenthesised callee) has no name here.
function calleeOf(view, fnNode) {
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
function readObjectText(view, node) {
    if (node.type !== "member_expression" && node.type !== "subscript_expression")
        return null;
    const objectNode = node.childForFieldName("object");
    return objectNode ? view.slice(objectNode.startIndex, objectNode.endIndex).trim() : null;
}
export function collectConstructs(source) {
    const view = buildCodeView(source);
    const tree = parseJavaScript(source);
    const calls = [];
    const binaries = [];
    const members = [];
    const assignments = [];
    const numbers = [];
    const text = (node) => view.slice(node.startIndex, node.endIndex).trim();
    walk(tree.rootNode, (node) => {
        if (node.type === "call_expression") {
            const fnNode = node.childForFieldName("function");
            const argsNode = node.childForFieldName("arguments");
            if (!fnNode || !argsNode)
                return;
            const callee = calleeOf(view, fnNode);
            const argTypes = [];
            const argTexts = [];
            const argStartIndices = [];
            const argCalleeObjects = [];
            const argCalleeNames = [];
            const argOperators = [];
            const argLeftTexts = [];
            const argRightTexts = [];
            const argLeftTypes = [];
            const argRightTypes = [];
            for (let i = 0; i < argsNode.namedChildCount; i += 1) {
                const arg = argsNode.namedChild(i);
                argTypes.push(arg.type);
                argTexts.push(text(arg));
                argStartIndices.push(arg.startIndex);
                if (arg.type === "call_expression") {
                    const argFn = arg.childForFieldName("function");
                    const inner = argFn ? calleeOf(view, argFn) : { object: null, name: null };
                    argCalleeObjects.push(inner.object);
                    argCalleeNames.push(inner.name);
                }
                else {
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
                }
                else {
                    argOperators.push(null);
                    argLeftTexts.push(null);
                    argRightTexts.push(null);
                    argLeftTypes.push(null);
                    argRightTypes.push(null);
                }
            }
            let parentType = null;
            let parentProperty = null;
            let parentOperator = null;
            let parentSiblingText = null;
            let parentSide = null;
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
                }
                else if (parent.type === "binary_expression") {
                    const op = parent.childForFieldName("operator");
                    const left = parent.childForFieldName("left");
                    const right = parent.childForFieldName("right");
                    parentOperator = op ? op.text : null;
                    if (left && left.startIndex === node.startIndex && left.endIndex === node.endIndex) {
                        parentSide = "left";
                        parentSiblingText = right ? text(right) : null;
                    }
                    else if (right && right.startIndex === node.startIndex && right.endIndex === node.endIndex) {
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
        }
        else if (node.type === "binary_expression") {
            const op = node.childForFieldName("operator");
            const left = node.childForFieldName("left");
            const right = node.childForFieldName("right");
            if (!op || !left || !right)
                return;
            let leftOperator = null;
            let leftRightText = null;
            let leftCalleeObject = null;
            let leftCalleeName = null;
            let leftArgTexts = null;
            if (left.type === "binary_expression") {
                const innerOp = left.childForFieldName("operator");
                const innerRight = left.childForFieldName("right");
                leftOperator = innerOp ? innerOp.text : null;
                leftRightText = innerRight ? text(innerRight) : null;
            }
            else if (left.type === "call_expression") {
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
                        leftArgTexts.push(text(leftArgs.namedChild(i)));
                    }
                }
            }
            let rightOperator = null;
            let rightLeftText = null;
            let rightCalleeObject = null;
            let rightCalleeName = null;
            if (right.type === "binary_expression") {
                const innerOp = right.childForFieldName("operator");
                const innerLeft = right.childForFieldName("left");
                rightOperator = innerOp ? innerOp.text : null;
                rightLeftText = innerLeft ? text(innerLeft) : null;
            }
            else if (right.type === "call_expression") {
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
        }
        else if (node.type === "member_expression") {
            const objectNode = node.childForFieldName("object");
            const propertyNode = node.childForFieldName("property");
            if (!objectNode || !propertyNode)
                return;
            members.push({
                startIndex: node.startIndex,
                objectText: text(objectNode),
                property: text(propertyNode),
            });
        }
        else if (node.type === "assignment_expression") {
            const op = node.childForFieldName("operator");
            if (!op)
                return;
            assignments.push({ startIndex: node.startIndex, operator: op.text });
        }
        else if (node.type === "number") {
            numbers.push({ startIndex: node.startIndex, text: text(node) });
        }
    });
    const byStart = (a, b) => a.startIndex - b.startIndex;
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
export function stripComments(source) {
    const tree = parseJavaScript(source);
    const ranges = [];
    walk(tree.rootNode, (node) => {
        if (node.type === "comment")
            ranges.push([node.startIndex, node.endIndex]);
    });
    if (ranges.length === 0)
        return source;
    ranges.sort((a, b) => a[0] - b[0]);
    let out = "";
    let cursor = 0;
    for (const [start, end] of ranges) {
        if (start < cursor)
            continue;
        out += source.slice(cursor, start) + " ";
        cursor = end;
    }
    out += source.slice(cursor);
    return out;
}
