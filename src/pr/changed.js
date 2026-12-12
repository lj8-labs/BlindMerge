// Changed-function detection for the PR integration.
//
// Implements §5.1 P3 of the v1 acceptance criteria:
//
//   - A function counts as changed when its definition — signature
//     or body — was added or modified in the PR. Comparison is on
//     the function's own source text, as discovery slices it, so a
//     function in a changed file whose definition did not change
//     is NOT changed and is not re-checked in v1.
//   - A deleted function is not checkable: it is listed as removed,
//     never counted as tested and never counted as a broke result.
//   - A function that moved files with an unchanged definition is
//     treated as not changed and listed as moved. A move is only
//     claimed when it is determined deterministically: same name
//     and byte-identical definition text in the old and new file.
//     Anything else is treated as removed + added, and the added
//     copy is checked.
//   - Files outside the walk's scope (a language no adapter is
//     registered for, test files, minified, dependency or build
//     output) contribute no functions; a change confined to them
//     changes nothing here.
//
// Deterministic throughout: files are visited in lexicographic
// path order, functions in source order, and the same base/head
// pair always yields the same lists in the same order.
import { adapterForFile } from "../language/adapter.js";
function byPath(a, b) {
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}
// Derive the changed-file list between two trees by comparing file
// contents path by path. This is the local-fixture counterpart of
// the list the GitHub API returns for a PR; both feed
// findChangedFunctions in the same shape:
//   { filename, status, previous_filename? }
// status is one of "added" | "modified" | "removed" | "renamed".
export function changedFilesBetween(baseFiles, headFiles) {
    const base = new Map(baseFiles.map((f) => [f.path, f.source]));
    const head = new Map(headFiles.map((f) => [f.path, f.source]));
    const changed = [];
    for (const path of [...head.keys()].sort()) {
        if (!base.has(path))
            changed.push({ filename: path, status: "added" });
        else if (base.get(path) !== head.get(path)) {
            changed.push({ filename: path, status: "modified" });
        }
    }
    for (const path of [...base.keys()].sort()) {
        if (!head.has(path))
            changed.push({ filename: path, status: "removed" });
    }
    return changed.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
}
// Find the changed functions of a PR.
//
// Input:
//   baseFiles    [{ path, source }] at the base SHA — at least the
//                base versions of the changed files.
//   headFiles    [{ path, source }] at the head SHA — likewise.
//   changedFiles the PR's changed-file list, in the shape above.
//
// Output:
//   changed    head discovery entries whose definition was added
//              or modified: { name, file, line, exported, eligible,
//              reason?, source, change: "added" | "modified" }.
//              Eligibility is discovery's classification
//              (D5) — this module invents no second definition.
//   notChanged entries for definitions the PR touched around but
//              did not change, and for definitions that left:
//              { name, file, reason } where reason is one of
//              "removed in this PR" or
//              "moved — definition unchanged" (with `toFile`).
//   filesConsidered  the in-scope changed files that were read.
export function findChangedFunctions({ baseFiles, headFiles, changedFiles }) {
    const baseMap = new Map(baseFiles.map((f) => [f.path, f.source]));
    const headMap = new Map(headFiles.map((f) => [f.path, f.source]));
    // Pair each changed file's base path with its head path. For a
    // rename the base lives under the previous filename.
    const pairs = [];
    const seenHead = new Set();
    for (const entry of [...changedFiles].sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0))) {
        const headPath = entry.filename;
        const basePath = entry.status === "renamed" && entry.previous_filename
            ? entry.previous_filename
            : entry.filename;
        if (seenHead.has(headPath))
            continue;
        seenHead.add(headPath);
        pairs.push({ basePath, headPath, status: entry.status });
    }
    const changed = [];
    const removedCandidates = [];
    const filesConsidered = [];
    for (const { basePath, headPath } of pairs) {
        // Discovery runs through each path's own language adapter,
        // chosen by extension. A path no registered adapter claims
        // is out of scope and holds no discoverable functions; a
        // claimed path's scope within its language is the adapter's
        // classifyPath (test files, minified output and the like
        // stay out). The two sides of a rename are classified
        // separately, so a file that changes language across the PR
        // is read by each side's own adapter.
        const headAdapter = adapterForFile(headPath);
        const baseAdapter = adapterForFile(basePath);
        const headInScope = headAdapter !== null && headAdapter.classifyPath(headPath).inScope;
        const baseInScope = baseAdapter !== null && baseAdapter.classifyPath(basePath).inScope;
        if (!headInScope && !baseInScope)
            continue;
        filesConsidered.push(headPath);
        const baseFns = baseInScope && baseMap.has(basePath)
            ? baseAdapter.discoverInSource(basePath, baseMap.get(basePath), { includeSource: true }).functions
            : [];
        const headFns = headInScope && headMap.has(headPath)
            ? headAdapter.discoverInSource(headPath, headMap.get(headPath), { includeSource: true }).functions
            : [];
        const baseByName = new Map();
        for (const fn of baseFns) {
            if (!baseByName.has(fn.name))
                baseByName.set(fn.name, []);
            baseByName.get(fn.name).push(fn);
        }
        const matchedBase = new Set();
        for (const fn of headFns) {
            const candidates = baseByName.get(fn.name) ?? [];
            const same = candidates.find((c) => !matchedBase.has(c) && c.source === fn.source);
            if (same) {
                matchedBase.add(same);
                continue; // definition unchanged, not a changed function
            }
            const modified = candidates.find((c) => !matchedBase.has(c));
            if (modified) {
                matchedBase.add(modified);
                changed.push({ ...fn, change: "modified" });
            }
            else {
                changed.push({ ...fn, change: "added" });
            }
        }
        for (const fn of baseFns) {
            if (!matchedBase.has(fn)) {
                removedCandidates.push({ name: fn.name, file: basePath, headFile: headPath, source: fn.source });
            }
        }
    }
    // Moved detection: a removed candidate and an added changed
    // function with the same name and identical definition text, in
    // different files, are one moved function — not a removal plus a
    // new function. Deterministic: candidates are consumed in order.
    const notChanged = [];
    const stillChanged = [];
    const addedPool = changed.filter((fn) => fn.change === "added");
    const consumedAdded = new Set();
    for (const candidate of removedCandidates) {
        const match = addedPool.find((fn) => !consumedAdded.has(fn) && fn.name === candidate.name &&
            fn.source === candidate.source && fn.file !== candidate.file);
        if (match) {
            consumedAdded.add(match);
            notChanged.push({
                name: candidate.name, file: candidate.file, toFile: match.file,
                reason: "moved: definition unchanged",
            });
        }
        else {
            notChanged.push({
                name: candidate.name, file: candidate.file, reason: "removed in this PR",
            });
        }
    }
    for (const fn of changed) {
        if (!consumedAdded.has(fn))
            stillChanged.push(fn);
    }
    return { changed: stillChanged, notChanged, filesConsidered };
}
