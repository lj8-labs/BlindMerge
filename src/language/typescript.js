// The TypeScript adapter: the language adapter interface's
// second implementation, registered after JavaScript.
//
// TypeScript is the cheapest second language in the set, as the
// universal language support investigation scoped it: it parses
// with the TypeScript grammar, most JavaScript rules transfer,
// and execution strips the type annotations and runs the result
// in the existing sandbox. This adapter is that sentence as code:
//
//   - Parsing is the TypeScript grammar's (src/parser/typescript.js):
//     stripTypes reads the TypeScript parse tree and blanks every
//     type-only construct, offsets and newlines preserved.
//   - Every stage then runs the JavaScript engine's own module
//     over the stripped text: discovery and its eligibility
//     classification, the purity screen, the extractor's rule
//     pack, the battery generator, the sandbox runner and the
//     guard suggester. The rules that transfer are the JavaScript
//     rules, all of them, because what they read after stripping
//     is the runtime shape they were written for: a non-null
//     assertion reads as the unchecked member access it is at
//     runtime, an `as` cast as the value it wraps, a typed
//     parameter as the parameter. No rule needed a TypeScript
//     variant, and none was forked.
//   - Discovery records carry the stripped source as the
//     function's own source, in the extractor form the scan runs:
//     what was classified is what is executed, exactly as the
//     JavaScript discovery contract states, and every line number
//     is the TypeScript file's own, because stripping preserves
//     offsets.
//
// What does not transfer, recorded plainly:
//
//   - Type-level evidence. The extractor reads runtime constructs
//     only, so an assumption that exists only in the types (a
//     parameter typed `number[]` that the body never treats as a
//     list) lists no assumption. That is the JavaScript engine's
//     own contract — rules fire on constructs, never on declared
//     shapes — applied unchanged.
//   - Enums and namespaces are not stripped (they carry runtime
//     meaning a blank cannot reproduce), .tsx files are not
//     claimed, and decorators are left as written for the sandbox
//     to turn away: see src/parser/typescript.js for the three.
//   - Whole-tree consumers that take a single adapter (a repo
//     scan, a PR check run) test a tree in one language per run,
//     as they did when JavaScript stood alone. The changed-
//     function finder already routes per file, so a TypeScript
//     change in a PR is found by this adapter today.
import { discoverInSource as discoverJavaScriptInSource, MAX_FILES_WALKED, } from "../discovery/discover.js";
import { checkPurity } from "../runner/purity.js";
import { extractAssumptions } from "../extractor/extract.js";
import { generateBattery, BATTERY_CAP } from "../battery/generate.js";
import { runCases } from "../runner/sandbox.js";
import { suggestForResult } from "../guard/suggest.js";
import { stripTypes } from "../parser/typescript.js";
export const TYPESCRIPT_EXTENSIONS = [".ts", ".mts", ".cts"];
// Whether a path is in TypeScript's scan scope, and when it is
// not, the plain-language category it was skipped under. The
// categories and the order of the checks mirror discovery's
// classifyPath for JavaScript, so a mixed tree's skipped list
// reads the same way whichever adapter walked it.
export function classifyTypeScriptPath(path) {
    const p = path.split("\\").join("/");
    const segments = p.split("/");
    const base = segments[segments.length - 1];
    if (segments.includes("node_modules"))
        return { inScope: false, category: "dependency code" };
    if (segments.includes(".git") || segments.includes(".hg") || segments.includes(".svn")) {
        return { inScope: false, category: "not source" };
    }
    if (segments.some((s) => s === "dist" || s === "build" || s === "vendor")) {
        return { inScope: false, category: "generated/vendored" };
    }
    if (/\.min\.(?:ts|mts|cts)$/i.test(base))
        return { inScope: false, category: "minified" };
    if (/\.test\.(?:ts|mts|cts)$/i.test(base) || /\.spec\.(?:ts|mts|cts)$/i.test(base) ||
        segments.includes("__tests__")) {
        return { inScope: false, category: "test file (out of v1 scan scope)" };
    }
    if (!TYPESCRIPT_EXTENSIONS.some((ext) => base.toLowerCase().endsWith(ext))) {
        return { inScope: false, category: "not TypeScript" };
    }
    return { inScope: true, category: null };
}
// Discovery over one TypeScript file: strip, then the JavaScript
// discovery over the stripped text, reported under the file's own
// path. The stripped text shares the source's offsets, so the
// records' lines are the TypeScript file's lines.
function discoverTypeScriptInSource(path, source, options = {}) {
    return discoverJavaScriptInSource(path, stripTypes(source), options);
}
// Discovery over a whole tree, in the same accounting shape the
// JavaScript walk returns (discovery's §3.3 identities, checked,
// not assumed), with TypeScript's own path classification.
function discoverTypeScriptInTree(files, options = {}) {
    const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const walked = sorted.slice(0, MAX_FILES_WALKED);
    const filesNotWalked = sorted.length - walked.length;
    const functions = [];
    const filesSkipped = [];
    const anonymousByFile = {};
    let filesScanned = 0;
    for (const file of walked) {
        const classification = classifyTypeScriptPath(file.path);
        if (!classification.inScope) {
            filesSkipped.push({ path: file.path, category: classification.category });
            continue;
        }
        filesScanned += 1;
        const found = discoverTypeScriptInSource(file.path, file.source, options);
        functions.push(...found.functions);
        if (found.anonymousCallbacks > 0)
            anonymousByFile[file.path] = found.anonymousCallbacks;
    }
    const eligible = functions.filter((f) => f.eligible);
    const ineligible = functions.filter((f) => !f.eligible);
    const anonymousCallbacks = Object.values(anonymousByFile).reduce((a, b) => a + b, 0);
    const skippedByCategory = {};
    for (const skipped of filesSkipped) {
        skippedByCategory[skipped.category] = (skippedByCategory[skipped.category] ?? 0) + 1;
    }
    const reconciliation = {
        filesReconcile: walked.length === filesScanned + filesSkipped.length,
        functionsReconcile: functions.length === eligible.length + ineligible.length,
        everyIneligibleHasReason: ineligible.every((f) => typeof f.reason === "string" && f.reason.length > 0),
    };
    reconciliation.ok = reconciliation.filesReconcile &&
        reconciliation.functionsReconcile && reconciliation.everyIneligibleHasReason;
    return {
        filesWalked: walked.length,
        filesScanned,
        filesSkipped,
        skippedByCategory,
        filesNotWalked,
        functions,
        eligible,
        ineligible,
        anonymousByFile,
        anonymousCallbacks,
        reconciliation,
    };
}
export const typescriptAdapter = {
    id: "typescript",
    extensions: TYPESCRIPT_EXTENSIONS,
    classifyPath: (path) => classifyTypeScriptPath(path),
    discoverInSource: (path, source, options) => discoverTypeScriptInSource(path, source, options),
    discoverInTree: (files, options) => discoverTypeScriptInTree(files, options),
    screen: (source) => checkPurity(stripTypes(source)),
    extract: (source) => extractAssumptions(stripTypes(source)),
    values: (source, options) => generateBattery(stripTypes(source), options),
    batteryCap: BATTERY_CAP,
    execute: (source, cases, options) => runCases(stripTypes(source), cases, options),
    guard: (source, result, options) => suggestForResult(stripTypes(source), result, options),
};
