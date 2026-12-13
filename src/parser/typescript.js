// Tree-sitter front end for TypeScript: the TypeScript grammar
// wired beside the JavaScript one (src/parser/parse.js), plus the
// type-stripping the TypeScript adapter runs on.
//
// TypeScript execution in this engine is type stripping, as the
// universal language support investigation scoped it: a TypeScript
// function's runtime behaviour is the behaviour of the JavaScript
// left once its type syntax is removed, and that JavaScript runs
// in the existing sandbox. stripTypes performs the removal from
// the TypeScript parse tree: every type-only construct (annotations,
// interfaces, type aliases, generics, casts, non-null assertions,
// overload and ambient signatures, type-only imports and exports)
// is blanked to spaces, character for character, with newlines
// preserved. The stripped text is therefore the same length as the
// source and every offset and line number in it is the offset and
// line number of the TypeScript original, so the JavaScript
// engine's discovery, extractor and runner read the stripped text
// and report positions that are true of the file the reader wrote.
//
// What stripping deliberately does not do:
//
//   - Enums and namespaces carry runtime meaning a blank cannot
//     reproduce, so they are left as written. The JavaScript parse
//     of a file using one fails, and the parse-error policy turns
//     its functions away rather than guessing at them.
//   - Decorators are left as written; they are runtime syntax the
//     sandbox realm cannot evaluate, so a decorated function's
//     assembled program does not parse and the scan records it as
//     not scanned, with that reason.
//   - .tsx files are not claimed by the TypeScript adapter at
//     all: JSX is markup, not type syntax, and stripping it is a
//     different piece of work.
//
// Parse-error policy, as for JavaScript: a function whose
// TypeScript parse subtree contains an ERROR node is turned away
// with a reason, never extracted from. functionParseErrorTypeScript
// implements that check for a single function's source. A syntax
// error inside a type-only construct is removed with the construct
// when the source is stripped, which is sound: the construct never
// reaches the runtime. A syntax error in runtime code survives
// stripping and is caught again by the JavaScript side's own
// parse-error check on the stripped text.
import Parser from "tree-sitter";
import TypeScript from "tree-sitter-typescript";
import { PARSE_ERROR_REASON, subtreeHasError } from "./parse.js";
let sharedParser = null;
function getParser() {
    if (sharedParser === null) {
        sharedParser = new Parser();
        sharedParser.setLanguage(TypeScript.typescript);
    }
    return sharedParser;
}
// Parse one TypeScript source text and return the tree-sitter tree.
export function parseTypeScript(source) {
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
// Node types that are a function in the TypeScript grammar: the
// JavaScript set, under the same names.
const FUNCTION_NODE_TYPES = new Set([
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "generator_function_expression",
    "arrow_function",
    "method_definition",
]);
// The first function node in a parsed TypeScript source, in source
// order, or null when the source holds no function at all.
export function firstTypeScriptFunctionNode(root) {
    let result = null;
    walk(root, (current) => {
        if (result === null && FUNCTION_NODE_TYPES.has(current.type)) {
            result = current;
        }
    });
    return result;
}
// The plain-language reason a single TypeScript function's source
// is turned away under the parse-error policy, or null when its
// function parses cleanly (or no function is present, which other
// layers report in their own terms). Mirrors functionParseError
// in src/parser/parse.js, against the TypeScript grammar.
export function functionParseErrorTypeScript(source) {
    if (typeof source !== "string" || source.trim() === "")
        return null;
    const tree = parseTypeScript(source);
    const fn = firstTypeScriptFunctionNode(tree.rootNode);
    if (fn === null) {
        return tree.rootNode.hasError ? PARSE_ERROR_REASON : null;
    }
    return subtreeHasError(fn) ? PARSE_ERROR_REASON : null;
}
// ---------------------------------------------------------------------------
// Type stripping
// ---------------------------------------------------------------------------
// Node types that are type syntax entire: blanking the whole node
// removes nothing the runtime could have executed. Declarations
// in this set that sit under an export statement are handled one
// level up (see EXPORTED_TYPE_ONLY below), so the export keyword
// never outlives the declaration it exported.
const TYPE_ONLY_NODES = new Set([
    "type_annotation",
    "asserts_annotation",
    "type_parameters",
    "type_arguments",
    "accessibility_modifier",
    "interface_declaration",
    "type_alias_declaration",
    "ambient_declaration",
    "function_signature",
    "method_signature",
    "abstract_method_signature",
]);
// Declaration node types which, when exported, make the whole
// export statement type-only.
const EXPORTED_TYPE_ONLY = new Set([
    "interface_declaration",
    "type_alias_declaration",
    "ambient_declaration",
    "function_signature",
]);
// Token types that are type-system modifiers when they appear as
// children of a class member: blanking them leaves the member's
// runtime shape (a field, a method) intact.
const MEMBER_MODIFIER_TOKENS = new Set(["readonly", "override", "abstract", "declare"]);
// The stripped form of a TypeScript source: the source with every
// type-only construct blanked to spaces, offsets and newlines
// preserved, as the header describes. Plain JavaScript passes
// through unchanged: it parses under this grammar too and holds
// no type-only constructs to blank.
export function stripTypes(source) {
    if (typeof source !== "string" || source === "")
        return source;
    const tree = parseTypeScript(source);
    const ranges = [];
    const blank = (from, to) => {
        if (to > from)
            ranges.push([from, to]);
    };
    // The token child of `node` with the given type, or null.
    const tokenChild = (node, type) => {
        for (let i = 0; i < node.childCount; i += 1) {
            const child = node.child(i);
            if (child.type === type)
                return child;
        }
        return null;
    };
    walk(tree.rootNode, (node) => {
        // A type-only import (import type ...) imports nothing the
        // runtime can call: the whole statement goes. An inline type
        // specifier (import { type Foo, bar }) loses only its `type`
        // token, which leaves the value imports standing.
        if (node.type === "import_statement") {
            if (tokenChild(node, "type"))
                blank(node.startIndex, node.endIndex);
            return;
        }
        if (node.type === "import_specifier" || node.type === "export_specifier") {
            const typeToken = tokenChild(node, "type");
            if (typeToken)
                blank(typeToken.startIndex, typeToken.endIndex);
            return;
        }
        // An exported type-only declaration, or an `export type ...`
        // clause: the whole export statement is type-only.
        if (node.type === "export_statement") {
            if (tokenChild(node, "type")) {
                blank(node.startIndex, node.endIndex);
                return;
            }
            for (let i = 0; i < node.namedChildCount; i += 1) {
                if (EXPORTED_TYPE_ONLY.has(node.namedChild(i).type)) {
                    blank(node.startIndex, node.endIndex);
                    return;
                }
            }
            return;
        }
        if (TYPE_ONLY_NODES.has(node.type)) {
            blank(node.startIndex, node.endIndex);
            return;
        }
        // An abstract class is a class: only the keyword goes.
        if (node.type === "abstract_class_declaration") {
            const keyword = tokenChild(node, "abstract");
            if (keyword)
                blank(keyword.startIndex, keyword.endIndex);
            return;
        }
        // Casts and checks the compiler performs and the runtime
        // never sees: `x as T` and `x satisfies T` are just `x` once
        // the operator and the type are gone.
        if (node.type === "as_expression" || node.type === "satisfies_expression") {
            const operator = tokenChild(node, node.type === "as_expression" ? "as" : "satisfies");
            if (operator)
                blank(operator.startIndex, node.endIndex);
            return;
        }
        // A non-null assertion is a postfix `!` the runtime never
        // checks: only the mark goes, the expression stays.
        if (node.type === "non_null_expression") {
            const mark = tokenChild(node, "!");
            if (mark)
                blank(mark.startIndex, mark.endIndex);
            return;
        }
        // An optional parameter's `?` is type syntax: a parameter
        // that may be absent is an ordinary parameter at runtime.
        if (node.type === "optional_parameter") {
            const mark = tokenChild(node, "?");
            if (mark)
                blank(mark.startIndex, mark.endIndex);
            return;
        }
        // A `this` parameter names no runtime argument at all: the
        // whole parameter goes, with the comma that follows it when
        // it leads the list, as it always does.
        if (node.type === "required_parameter") {
            const pattern = node.childForFieldName("pattern");
            if (pattern && pattern.type === "this") {
                let end = node.endIndex;
                const parent = node.parent;
                if (parent) {
                    let past = false;
                    for (let i = 0; i < parent.childCount; i += 1) {
                        const sibling = parent.child(i);
                        if (sibling.startIndex === node.startIndex && sibling.endIndex === node.endIndex) {
                            past = true;
                            continue;
                        }
                        if (past && sibling.type === ",") {
                            end = sibling.endIndex;
                            break;
                        }
                        if (past)
                            break;
                    }
                }
                blank(node.startIndex, end);
            }
            return;
        }
        // Class members: a definite-assignment `!` and the modifier
        // tokens go; a `declare` field is ambient, so it goes entire.
        if (node.type === "public_field_definition" || node.type === "method_definition") {
            if (node.type === "public_field_definition" && tokenChild(node, "declare")) {
                blank(node.startIndex, node.endIndex);
                return;
            }
            for (let i = 0; i < node.childCount; i += 1) {
                const child = node.child(i);
                if (child.type === "!")
                    blank(child.startIndex, child.endIndex);
                else if (!child.isNamed && MEMBER_MODIFIER_TOKENS.has(child.type)) {
                    blank(child.startIndex, child.endIndex);
                }
            }
            return;
        }
        // A definite assignment on a variable (`let x!: number`) is
        // the same mark in a declarator: only the `!` goes.
        if (node.type === "variable_declarator") {
            const mark = tokenChild(node, "!");
            if (mark)
                blank(mark.startIndex, mark.endIndex);
            return;
        }
        // An implements clause names interfaces only: it goes, the
        // class and any extends clause stay.
        if (node.type === "implements_clause") {
            blank(node.startIndex, node.endIndex);
        }
    });
    if (ranges.length === 0)
        return source;
    const chars = source.split("");
    for (const [from, to] of ranges) {
        for (let k = from; k < to; k += 1) {
            if (chars[k] !== "\n" && chars[k] !== "\r")
                chars[k] = " ";
        }
    }
    return chars.join("");
}
