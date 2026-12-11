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
// nothing here names a second language. The extractor's rules all
// read their constructs from the tree queries below
// (collectConstructs and prepareSource): the expression-shaped
// families from the construct lists, and the statement- and
// pattern-shaped families from the structure lists (loops, member
// chains, guard shapes, function shapes) the same single parse
// produces.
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
    return viewFromTree(source, parseJavaScript(source));
}
// The code view of an already-parsed source, so a caller that
// parses a source once can build the view and every tree query
// from the same tree.
function viewFromTree(source, tree) {
    const chars = source.split("");
    const blank = (from, to) => {
        for (let k = from; k < to; k += 1) {
            if (chars[k] !== "\n" && chars[k] !== "\r")
                chars[k] = " ";
        }
    };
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
// The code-view text of a node, trimmed: literal contents are
// blanked in the view, so this is the construct's text as the
// view-based checks always read it.
function textOf(view, node) {
    return view.slice(node.startIndex, node.endIndex).trim();
}
// A node with any parentheses around it unwrapped: the core
// expression the parentheses group.
function coreOf(node) {
    let current = node;
    while (current.type === "parenthesized_expression" && current.namedChildCount >= 1) {
        current = current.namedChild(0);
    }
    return current;
}
// A call node's callee name and argument texts, for reading a call
// that sits in the object position of another construct.
function callInfoOf(view, callNode) {
    const fnNode = callNode.childForFieldName("function");
    const argsNode = callNode.childForFieldName("arguments");
    const callee = fnNode
        ? calleeOf(view, fnNode)
        : { object: null, objectType: null, name: null, nameIndex: callNode.startIndex };
    const argTexts = [];
    if (argsNode) {
        for (let i = 0; i < argsNode.namedChildCount; i += 1) {
            argTexts.push(textOf(view, argsNode.namedChild(i)));
        }
    }
    return { name: callee.name, argTexts, argCount: argTexts.length };
}
// The identifier alphabet the extractor's text checks read names
// in: a name outside it was never lifted out by them.
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/;
// The parameter names of a function node: the leading identifier
// of each parameter (defaults and rest parameters yield theirs;
// patterns yield none), in source order.
function paramsOf(fnNode) {
    const single = fnNode.childForFieldName("parameter");
    if (single) {
        return single.type === "identifier" && IDENTIFIER_PATTERN.test(single.text)
            ? [single.text]
            : [];
    }
    const paramsNode = fnNode.childForFieldName("parameters");
    if (!paramsNode)
        return [];
    if (paramsNode.type === "identifier") {
        return IDENTIFIER_PATTERN.test(paramsNode.text) ? [paramsNode.text] : [];
    }
    if (paramsNode.type !== "formal_parameters")
        return [];
    const names = [];
    for (let i = 0; i < paramsNode.namedChildCount; i += 1) {
        const child = paramsNode.namedChild(i);
        let name = null;
        if (child.type === "identifier") {
            name = child.text;
        }
        else if (child.type === "assignment_pattern") {
            const left = child.childForFieldName("left");
            if (left && left.type === "identifier")
                name = left.text;
        }
        else if (child.type === "rest_pattern") {
            for (let j = 0; j < child.namedChildCount; j += 1) {
                const inner = child.namedChild(j);
                if (inner.type === "identifier") {
                    name = inner.text;
                    break;
                }
            }
        }
        if (name !== null && IDENTIFIER_PATTERN.test(name))
            names.push(name);
    }
    return names;
}
// A callback argument's parameter names when every parameter is a
// plain identifier (the shape the text checks read a callback's
// parameters in); null for any other parameter shape.
function callbackParamsOf(fnNode) {
    const single = fnNode.childForFieldName("parameter");
    if (single)
        return single.type === "identifier" ? [single.text] : null;
    const paramsNode = fnNode.childForFieldName("parameters");
    if (!paramsNode)
        return null;
    if (paramsNode.type === "identifier")
        return [paramsNode.text];
    if (paramsNode.type !== "formal_parameters")
        return null;
    const names = [];
    for (let i = 0; i < paramsNode.namedChildCount; i += 1) {
        const child = paramsNode.namedChild(i);
        if (child.type !== "identifier")
            return null;
        names.push(child.text);
    }
    return names;
}
// The shape of one function node, or null when its name is outside
// the identifier alphabet the text checks read.
function shapeOf(fnNode, kind, name) {
    if (name !== null && !IDENTIFIER_PATTERN.test(name))
        return null;
    const body = fnNode.childForFieldName("body");
    if (!body)
        return null;
    let isAsync = false;
    for (let i = 0; i < fnNode.childCount; i += 1) {
        if (fnNode.child(i).type === "async")
            isAsync = true;
    }
    const expressionBody = body.type !== "statement_block";
    return {
        kind,
        name,
        params: paramsOf(fnNode),
        bodyStart: body.startIndex,
        bodyEnd: expressionBody ? body.endIndex : body.endIndex - 1,
        expressionBody,
        isAsync,
        isGenerator: fnNode.type.startsWith("generator"),
        nodeStart: fnNode.startIndex,
    };
}
// The condition expression of an if or loop statement: the node
// inside the statement's parentheses.
function conditionInner(node) {
    const cond = node.childForFieldName("condition");
    if (!cond)
        return null;
    if (cond.type === "parenthesized_expression" && cond.namedChildCount >= 1) {
        return cond.namedChild(0);
    }
    return cond;
}
// A condition node's directly-binary shape, when it is one.
function directBinary(view, node) {
    if (!node || node.type !== "binary_expression") {
        return { operator: null, leftText: null, rightText: null, rightType: null };
    }
    const op = node.childForFieldName("operator");
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    return {
        operator: op ? op.text : null,
        leftText: left ? textOf(view, left) : null,
        rightText: right ? textOf(view, right) : null,
        rightType: right ? right.type : null,
    };
}
// Does a statement run a return or throw unconditionally: itself,
// or a bare block holding one at its top level? A return nested
// inside an inner if, loop or callback does not count: the branch
// can fall through past it.
function exitsUnconditionally(node) {
    if (node.type === "return_statement" || node.type === "throw_statement")
        return true;
    if (node.type === "statement_block") {
        for (let i = 0; i < node.namedChildCount; i += 1) {
            const child = node.namedChild(i);
            if (child.type === "comment")
                continue;
            if (exitsUnconditionally(child))
                return true;
        }
    }
    return false;
}
// The complement of a guard condition: the comparisons and the
// connectives swapped together (=== <-> !==, || <-> &&).
function complementOf(cond) {
    return cond
        .replace(/===/g, "\u0001").replace(/!==/g, "\u0002")
        .replace(/\|\|/g, "\u0003").replace(/&&/g, "\u0004")
        .replace(/\u0001/g, "!==").replace(/\u0002/g, "===")
        .replace(/\u0003/g, "&&").replace(/\u0004/g, "||");
}
// The dead-code edge of a function body block, from its top-level
// statements: the end of an unconditional return, or of the second
// of two guard returns whose conditions are complements of each
// other. Only an unbraced guard return counts (an if whose branch
// is a bare return statement); any other statement between two
// guards, an else branch included, breaks the chain.
function deadFromOf(view, block) {
    const guardConditions = [];
    for (let i = 0; i < block.namedChildCount; i += 1) {
        const stmt = block.namedChild(i);
        if (stmt.type === "comment")
            continue;
        if (stmt.type === "return_statement")
            return stmt.endIndex;
        if (stmt.type === "if_statement") {
            const consequent = stmt.childForFieldName("consequence");
            if (consequent && consequent.type === "return_statement") {
                const condNode = conditionInner(stmt);
                const cond = condNode ? textOf(view, condNode).replace(/\s+/g, "") : "";
                if (guardConditions.some((seen) => complementOf(seen) === cond)) {
                    return consequent.endIndex;
                }
                guardConditions.push(cond);
                // An else branch is a further statement of its own, and it
                // is not a guard: it breaks the chain like any other.
                if (stmt.childForFieldName("alternate"))
                    guardConditions.length = 0;
                continue;
            }
        }
        guardConditions.length = 0;
    }
    return -1;
}
// The keyword guard shape of an if or loop statement.
function kwGuardOf(view, node, isWhile) {
    const condNode = conditionInner(node);
    const condText = condNode ? textOf(view, condNode) : "";
    if (node.type === "do_while_statement") {
        // The condition sits after the body it guards, and the text
        // checks read an empty branch span for it: it never controls
        // a construct.
        return {
            startIndex: node.startIndex, condText,
            branchStart: node.endIndex, branchEnd: node.endIndex - 1,
            elseStart: null, elseEnd: null, isWhile: true, branchExits: false,
        };
    }
    const consequent = node.childForFieldName("consequence");
    const alternate = node.childForFieldName("alternate");
    return {
        startIndex: node.startIndex,
        condText,
        branchStart: consequent ? consequent.startIndex : node.endIndex,
        branchEnd: consequent ? consequent.endIndex - 1 : node.endIndex - 1,
        elseStart: alternate ? alternate.startIndex : null,
        elseEnd: alternate ? alternate.endIndex - 1 : null,
        isWhile,
        branchExits: consequent ? exitsUnconditionally(consequent) : false,
    };
}
// The atom shapes the guard helper reads polarity from, as an
// anchored pattern over a construct's own text.
const ATOM_TEXT_PATTERN = /^(?:[A-Za-z_$][\w$]*(?:\s*\.\s*length)?\s*(?:===|==|!==|!=|>=|<=|>|<)\s*\d+|0\s*(?:===|==)\s*[A-Za-z_$][\w$]*|!\s*[A-Za-z_$][\w$]*(?:\s*\.\s*length)?)$/;
// Node types that can sit in a binding's value position as a
// function.
const FUNCTION_VALUE_TYPES = new Set([
    "function_expression",
    "generator_function_expression",
    "arrow_function",
]);
// Parse a source once and index everything the extractor reads
// from the tree: the code view, the construct and structure
// lists, the function shapes keyed by start position, and the
// candidate start positions a module scan visits, in source
// order.
function indexSource(source) {
    const tree = parseJavaScript(source);
    const view = viewFromTree(source, tree);
    const calls = [];
    const binaries = [];
    const members = [];
    const assignments = [];
    const numbers = [];
    const subscripts = [];
    const chains = [];
    const loops = [];
    const ifs = [];
    const objects = [];
    const identifiers = [];
    const unaries = [];
    const kwGuards = [];
    const atoms = [];
    const ternaries = [];
    const emptyBraces = [];
    const deadBodies = [];
    const shapes = new Map();
    const candidateSet = new Set();
    const text = (node) => textOf(view, node);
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
            const argEndIndices = [];
            const argCallbackParams = [];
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
                argEndIndices.push(arg.endIndex);
                argCallbackParams.push(FUNCTION_VALUE_TYPES.has(arg.type) ? callbackParamsOf(arg) : null);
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
            let calleeObjectCallName = null;
            let calleeObjectCallArgTexts = null;
            let calleeObjectCallArgCount = null;
            if (fnNode.type === "member_expression") {
                const objectNode = fnNode.childForFieldName("object");
                if (objectNode && objectNode.type === "call_expression") {
                    const info = callInfoOf(view, objectNode);
                    calleeObjectCallName = info.name;
                    calleeObjectCallArgTexts = info.argTexts;
                    calleeObjectCallArgCount = info.argCount;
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
                endIndex: node.endIndex,
                calleeNameIndex: callee.nameIndex,
                openParenIndex: argsNode.startIndex,
                calleeObject: callee.object,
                calleeObjectType: callee.objectType,
                calleeName: callee.name,
                argCount: argTypes.length,
                argTypes,
                argTexts,
                argStartIndices,
                argEndIndices,
                argCallbackParams,
                calleeObjectCallName,
                calleeObjectCallArgTexts,
                calleeObjectCallArgCount,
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
            const coreLeft = coreOf(left);
            const coreRight = coreOf(right);
            let leftCoreOperator = null;
            let leftCoreLeftText = null;
            let leftCoreRightText = null;
            let leftCoreLeftObjectText = null;
            let leftCoreLeftIndexType = null;
            if (coreLeft.type === "binary_expression") {
                const innerOp = coreLeft.childForFieldName("operator");
                const innerLeft = coreLeft.childForFieldName("left");
                const innerRight = coreLeft.childForFieldName("right");
                leftCoreOperator = innerOp ? innerOp.text : null;
                leftCoreLeftText = innerLeft ? text(innerLeft) : null;
                leftCoreRightText = innerRight ? text(innerRight) : null;
                if (innerLeft && innerLeft.type === "subscript_expression") {
                    leftCoreLeftObjectText = readObjectText(view, innerLeft);
                    const indexNode = innerLeft.childForFieldName("index");
                    leftCoreLeftIndexType = indexNode ? indexNode.type : null;
                }
            }
            binaries.push({
                startIndex: node.startIndex,
                endIndex: node.endIndex,
                leftEndIndex: left.endIndex,
                operatorIndex: op.startIndex,
                operator: op.text,
                leftType: left.type,
                rightType: right.type,
                leftText: text(left),
                rightText: text(right),
                leftProperty: left.type === "member_expression"
                    ? (left.childForFieldName("property") ? text(left.childForFieldName("property")) : null)
                    : null,
                rightProperty: right.type === "member_expression"
                    ? (right.childForFieldName("property") ? text(right.childForFieldName("property")) : null)
                    : null,
                leftCoreText: text(coreLeft),
                rightCoreText: text(coreRight),
                leftCoreOperator,
                leftCoreLeftText,
                leftCoreRightText,
                leftCoreLeftObjectText,
                leftCoreLeftIndexType,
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
            if (ATOM_TEXT_PATTERN.test(text(node))) {
                atoms.push({ startIndex: node.startIndex, endIndex: node.endIndex, text: text(node) });
            }
        }
        else if (node.type === "member_expression") {
            const objectNode = node.childForFieldName("object");
            const propertyNode = node.childForFieldName("property");
            if (!objectNode || !propertyNode)
                return;
            let objectCallName = null;
            let objectCallArgTexts = null;
            let objectCallArgCount = null;
            if (objectNode.type === "call_expression") {
                const info = callInfoOf(view, objectNode);
                objectCallName = info.name;
                objectCallArgTexts = info.argTexts;
                objectCallArgCount = info.argCount;
            }
            members.push({
                startIndex: node.startIndex,
                objectText: text(objectNode),
                objectType: objectNode.type,
                property: text(propertyNode),
                objectCallName,
                objectCallArgTexts,
                objectCallArgCount,
            });
            // Maximal member chains: a member read that is not itself
            // the object of another member read.
            const parent = node.parent;
            let isLink = false;
            if (parent && parent.type === "member_expression") {
                const parentObject = parent.childForFieldName("object");
                if (parentObject && parentObject.startIndex === node.startIndex &&
                    parentObject.endIndex === node.endIndex)
                    isLink = true;
            }
            if (!isLink) {
                const links = [];
                let current = node;
                while (current.type === "member_expression") {
                    const linkProperty = current.childForFieldName("property");
                    const linkObject = current.childForFieldName("object");
                    if (!linkProperty || !linkObject)
                        break;
                    let optional = false;
                    for (let i = 0; i < current.childCount; i += 1) {
                        if (current.child(i).type === "optional_chain")
                            optional = true;
                    }
                    links.unshift({ property: text(linkProperty), optional });
                    current = linkObject;
                }
                if (current.type === "identifier" && links.length > 0) {
                    const parts = [current.text];
                    const seps = [];
                    for (const link of links) {
                        seps.push(link.optional ? "?." : ".");
                        parts.push(link.property);
                    }
                    let followedByCall = false;
                    if (parent && parent.type === "call_expression") {
                        const fnNode = parent.childForFieldName("function");
                        if (fnNode && fnNode.startIndex === node.startIndex &&
                            fnNode.endIndex === node.endIndex)
                            followedByCall = true;
                    }
                    chains.push({
                        startIndex: node.startIndex, endIndex: node.endIndex,
                        root: current.text, parts, seps, followedByCall,
                    });
                }
            }
        }
        else if (node.type === "assignment_expression" || node.type === "augmented_assignment_expression") {
            // The operator is an unnamed token child in this grammar (it
            // has no field), so it is read from the token between the two
            // operands.
            let op = null;
            for (let i = 0; i < node.childCount; i += 1) {
                const token = node.child(i);
                if (!token.isNamed && /^(?:=|\+=|-=|\*=|\/=|%=|\*\*=|<<=|>>=|>>>=|&=|\|=|\^=|&&=|\|\|=|\?\?=)$/.test(token.text)) {
                    op = token;
                    break;
                }
            }
            const left = node.childForFieldName("left");
            const right = node.childForFieldName("right");
            if (!op || !left || !right)
                return;
            const leftObject = left.childForFieldName("object");
            const leftIndex = left.type === "subscript_expression"
                ? left.childForFieldName("index") : null;
            assignments.push({
                startIndex: node.startIndex,
                endIndex: node.endIndex,
                operator: op.text,
                leftType: left.type,
                leftText: text(left),
                leftObjectText: readObjectText(view, left),
                leftObjectType: leftObject ? leftObject.type : null,
                leftIndexText: leftIndex ? text(leftIndex) : null,
                leftIndexType: leftIndex ? leftIndex.type : null,
                rightType: right.type,
                rightText: text(right),
                rightStartIndex: right.startIndex,
                rightCoreStartIndex: coreOf(right).startIndex,
            });
        }
        else if (node.type === "number") {
            numbers.push({ startIndex: node.startIndex, text: text(node) });
        }
        if (node.type === "subscript_expression") {
            const objectNode = node.childForFieldName("object");
            const indexNode = node.childForFieldName("index");
            if (objectNode && indexNode) {
                subscripts.push({
                    startIndex: node.startIndex, endIndex: node.endIndex,
                    objectText: text(objectNode), objectType: objectNode.type,
                    indexText: text(indexNode), indexType: indexNode.type,
                });
            }
        }
        if (node.type === "for_statement") {
            const initializer = node.childForFieldName("initializer");
            let declaredName = null;
            let declaredKind = null;
            let declaratorCount = 0;
            let initValueText = null;
            if (initializer &&
                (initializer.type === "lexical_declaration" || initializer.type === "variable_declaration")) {
                declaredKind = initializer.type === "variable_declaration"
                    ? "var"
                    : (initializer.child(0) ? initializer.child(0).text : null);
                for (let i = 0; i < initializer.namedChildCount; i += 1) {
                    const declarator = initializer.namedChild(i);
                    if (declarator.type !== "variable_declarator")
                        continue;
                    declaratorCount += 1;
                    if (declaratorCount === 1) {
                        const nameNode = declarator.childForFieldName("name");
                        const valueNode = declarator.childForFieldName("value");
                        declaredName = nameNode && nameNode.type === "identifier" ? nameNode.text : null;
                        initValueText = valueNode ? text(valueNode) : null;
                    }
                }
            }
            const cond = node.childForFieldName("condition");
            const direct = directBinary(view, cond);
            loops.push({
                startIndex: node.startIndex, kind: "for",
                declaredName, declaredKind, declaratorCount, initValueText,
                conditionText: cond ? text(cond) : null,
                conditionOperator: direct.operator,
                conditionLeftText: direct.leftText,
                conditionRightText: direct.rightText,
                conditionRightType: direct.rightType,
            });
        }
        else if (node.type === "while_statement" || node.type === "do_while_statement") {
            const inner = conditionInner(node);
            const direct = directBinary(view, inner);
            loops.push({
                startIndex: node.startIndex,
                kind: node.type === "while_statement" ? "while" : "do-while",
                declaredName: null, declaredKind: null, declaratorCount: 0, initValueText: null,
                conditionText: inner ? text(inner) : null,
                conditionOperator: direct.operator,
                conditionLeftText: direct.leftText,
                conditionRightText: direct.rightText,
                conditionRightType: direct.rightType,
            });
            kwGuards.push(kwGuardOf(view, node, true));
        }
        if (node.type === "if_statement") {
            const inner = conditionInner(node);
            ifs.push({ startIndex: node.startIndex, conditionText: inner ? text(inner) : "" });
            kwGuards.push(kwGuardOf(view, node, false));
        }
        if (node.type === "object") {
            const spreadTexts = [];
            const spreadTypes = [];
            let childCount = 0;
            for (let i = 0; i < node.namedChildCount; i += 1) {
                const child = node.namedChild(i);
                if (child.type === "comment")
                    continue;
                childCount += 1;
                if (child.type === "spread_element" && child.namedChildCount >= 1) {
                    const value = child.namedChild(0);
                    spreadTexts.push(text(value));
                    spreadTypes.push(value.type);
                }
            }
            objects.push({ startIndex: node.startIndex, childCount, spreadTexts, spreadTypes });
            if (childCount === 0)
                emptyBraces.push(node.startIndex);
        }
        if (node.type === "statement_block") {
            let hasCode = false;
            for (let i = 0; i < node.namedChildCount; i += 1) {
                if (node.namedChild(i).type !== "comment") {
                    hasCode = true;
                    break;
                }
            }
            if (!hasCode)
                emptyBraces.push(node.startIndex);
        }
        if (node.type === "identifier" || node.type === "property_identifier") {
            identifiers.push({ startIndex: node.startIndex, text: node.text });
        }
        if (node.type === "unary_expression") {
            const op = node.childForFieldName("operator");
            const arg = node.childForFieldName("argument");
            if (op && arg) {
                unaries.push({
                    startIndex: node.startIndex, endIndex: node.endIndex,
                    operator: op.text,
                    argText: text(arg), argType: arg.type,
                    argObjectText: readObjectText(view, arg),
                    argProperty: arg.type === "member_expression"
                        ? (arg.childForFieldName("property") ? text(arg.childForFieldName("property")) : null)
                        : null,
                });
                if (op.text === "!" && ATOM_TEXT_PATTERN.test(text(node))) {
                    atoms.push({ startIndex: node.startIndex, endIndex: node.endIndex, text: text(node) });
                }
            }
        }
        if (node.type === "ternary_expression") {
            const cond = node.childForFieldName("condition");
            const cons = node.childForFieldName("consequence");
            const alt = node.childForFieldName("alternative");
            let questionIndex = -1;
            let colonIndex = -1;
            for (let i = 0; i < node.childCount; i += 1) {
                const token = node.child(i);
                if (token.type === "?" && questionIndex === -1)
                    questionIndex = token.startIndex;
                else if (token.type === ":" && colonIndex === -1)
                    colonIndex = token.startIndex;
            }
            if (cond && cons && alt && questionIndex !== -1 && colonIndex !== -1) {
                ternaries.push({
                    startIndex: node.startIndex,
                    condStart: cond.startIndex, condEnd: cond.endIndex,
                    questionIndex, colonIndex,
                    consStart: cons.startIndex, altStart: alt.startIndex,
                    endIndex: node.endIndex,
                });
            }
        }
        if (FUNCTION_NODE_TYPES.has(node.type) && node.type !== "method_definition") {
            const body = node.childForFieldName("body");
            if (body && body.type === "statement_block") {
                deadBodies.push({
                    startIndex: body.startIndex, endIndex: body.endIndex,
                    deadFrom: deadFromOf(view, body),
                });
            }
            if (node.type === "function_declaration" || node.type === "generator_function_declaration") {
                const nameNode = node.childForFieldName("name");
                const shape = shapeOf(node, "declaration", nameNode ? nameNode.text : null);
                if (shape) {
                    shapes.set(node.startIndex, shape);
                    if (shape.name !== null && !shape.isAsync && !shape.isGenerator) {
                        candidateSet.add(node.startIndex);
                    }
                }
            }
            else {
                // Function expressions and arrows: keyed under the node's
                // own start. A named function expression is also keyed
                // under its `function` keyword, the position a module scan
                // lands on for a callback argument, and is a scan candidate
                // there unless it is a binding's own value (the binding is
                // the candidate for that function).
                const nameNode = node.childForFieldName("name");
                const shape = shapeOf(node, "bare", nameNode ? nameNode.text : null);
                if (shape) {
                    shapes.set(node.startIndex, shape);
                    if (node.type === "function_expression" && shape.name !== null) {
                        for (let i = 0; i < node.childCount; i += 1) {
                            const token = node.child(i);
                            if (token.type === "function") {
                                if (token.startIndex !== node.startIndex) {
                                    shapes.set(token.startIndex, shape);
                                }
                                const parent = node.parent;
                                if (!parent || parent.type !== "variable_declarator") {
                                    candidateSet.add(token.startIndex);
                                }
                                break;
                            }
                        }
                    }
                }
            }
        }
        if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
            let firstDeclarator = null;
            for (let i = 0; i < node.namedChildCount; i += 1) {
                const child = node.namedChild(i);
                if (child.type === "variable_declarator") {
                    firstDeclarator = child;
                    break;
                }
            }
            if (firstDeclarator) {
                const nameNode = firstDeclarator.childForFieldName("name");
                const valueNode = firstDeclarator.childForFieldName("value");
                if (nameNode && nameNode.type === "identifier" && valueNode &&
                    FUNCTION_VALUE_TYPES.has(valueNode.type)) {
                    const shape = shapeOf(valueNode, "binding", nameNode.text);
                    if (shape) {
                        shapes.set(node.startIndex, shape);
                        candidateSet.add(node.startIndex);
                    }
                }
            }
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
    subscripts.sort(byStart);
    chains.sort(byStart);
    loops.sort(byStart);
    ifs.sort(byStart);
    objects.sort(byStart);
    identifiers.sort(byStart);
    unaries.sort(byStart);
    kwGuards.sort(byStart);
    atoms.sort(byStart);
    ternaries.sort(byStart);
    emptyBraces.sort((a, b) => a - b);
    deadBodies.sort(byStart);
    const candidates = [...candidateSet].sort((a, b) => a - b);
    return {
        view,
        constructs: {
            calls, binaries, members, assignments, numbers,
            subscripts, chains, loops, ifs, objects, identifiers,
            unaries, kwGuards, atoms, ternaries, emptyBraces, deadBodies,
        },
        shapes,
        candidates,
    };
}
export function collectConstructs(source) {
    return indexSource(source).constructs;
}
// Parse a source once and return everything the extractor reads
// from it: the code view, the tree queries, the function shapes
// and the module-scan candidates. The extractor prepares each
// source once and passes the result into its context builder, so
// a module with N functions is parsed once for its constructs,
// not once per function.
export function prepareSource(source) {
    return indexSource(source);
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
