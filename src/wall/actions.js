// Per-function actions for the scan results wall
// (design §6.7).
//
// The wall itself (scan-wall.js) only renders; this module is the
// engine wiring behind its three per-function actions:
//
//   Add your own input — the user supplies one extra input (a
//     list of arguments) for one function. The input joins that
//     function's user inputs and the function is re-run, so the
//     added input lands as a new tile through the same sandbox
//     and the function's summary sentence updates its N.
//   Re-test this function — re-runs that one function only, with
//     the identical battery plus any user-added inputs, so the
//     results stay comparable (design §6.7). The re-run is
//     scanFunction (src/scan/scan.js) — the same S1 run a repo
//     scan performs, never a second engine.
//   Copy result — the function's summary sentence plus its red
//     tiles (assumption, input, output, and the suggested guard
//     where a tile carries one) as plain text: the sharing unit,
//     with no separate report format.
//
// A session is created from the tree a scan ran over plus the
// scan result. A re-run replaces that function's entry in a NEW
// scan object — the scan handed in is never mutated — with the
// totals and the summary line recomputed as plain sums over the
// scanned functions, the scan's own aggregation (§4 S4). Counts
// do not change: a re-tested function was scanned and stays
// scanned, and the scan's state and partial labelling are
// untouched. If a re-run cannot complete — the engine turns the
// function away this time, or every input times out — the
// session reports the reason and keeps the previous result in
// place: a failed re-test never silently replaces a real result
// with nothing, and an added input that did not run is rolled
// back out of the session rather than claimed.
//
// Like scan.js, this module is Node-side: the sandbox runs in
// worker threads. The rendering modules stay free of it, so the
// browser wall and the tests share the rendering unchanged.
import { discoverInTree } from "../discovery/discover.js";
import { scanFunction, scanSummaryLine, SCAN_LIMITS } from "../scan/scan.js";
import { functionLine } from "./copy.js";
// The identity the wall already keys a function by (scan-wall.js
// renders it into data-wall-for): file, name and line together.
export function functionKey(fn) {
    return `${fn.file}::${fn.name}::${fn.line}`;
}
function sameFunction(a, b) {
    return a.file === b.file && a.name === b.name && a.line === b.line;
}
// The scanned entry for one function, or null when this scan has
// no result for it (skipped and not-yet-tested functions carry no
// tiles, so the §6.7 actions do not apply to them).
export function findScannedFunction(scan, ref) {
    return scan.scanned.find((fn) => sameFunction(fn, ref)) ?? null;
}
// Read the text a user typed as one input: a JSON list of
// arguments, e.g. [null, 10]. Anything else — not JSON, or JSON
// that is not a list — is not an input, and nothing is run for
// it. The wall shows copy.OWN_INPUT_UNREADABLE for a { ok: false }
// result.
export function parseOwnInput(text) {
    let value;
    try {
        value = JSON.parse(String(text ?? ""));
    }
    catch {
        return { ok: false };
    }
    if (!Array.isArray(value))
        return { ok: false };
    return { ok: true, args: value };
}
// The §6.7 sharing unit for one scanned function: its own
// summary sentence, then every tile that did not hold — the
// assumption, the exact input, what the function did, and the
// suggested guard where the tile carries one.
export function copyResultText(fn) {
    const lines = [`${fn.name}: ${functionLine(fn)}`];
    const broke = fn.rows.filter((row) => row.status === "broke");
    if (broke.length > 0) {
        lines.push("", "Didn't hold:");
        for (const row of broke) {
            lines.push(`- ${row.assumption}`);
            lines.push(`  Input: ${row.input} → ${row.output}`);
            if (row.guard)
                lines.push(`  Suggested guard: ${row.guard}`);
        }
    }
    return lines.join("\n");
}
// A new scan object with one scanned function replaced by its
// re-run entry, the totals recomputed as plain sums and the
// summary line rebuilt from them — the scan's own aggregation,
// so the wall's summary block stays derivable from its tiles
// (§6.8).
export function applyFunctionResult(scan, entry) {
    const scanned = scan.scanned.map((fn) => (sameFunction(fn, entry) ? entry : fn));
    const totals = { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0, assumptionsBroke: 0 };
    for (const fn of scanned) {
        totals.inputs += fn.summary.inputs;
        totals.assumptionsTested += fn.summary.assumptionsTested;
        totals.assumptionsHeld += fn.summary.assumptionsHeld;
        totals.assumptionsBroke += fn.summary.assumptionsBroke;
    }
    return {
        ...scan,
        scanned,
        totals,
        summaryLine: scan.state !== "failed" && scanned.length > 0 && totals.inputs > 0
            ? scanSummaryLine(totals)
            : scan.summaryLine,
    };
}
// Create the actions session for one scan. `files` is the tree
// the scan ran over ([{ path, source }], any order — the session
// walks it in the scan's own D1 order, under the scan's recorded
// file bound). Options: batteryCap and runner override the scan's
// recorded bounds; by default a re-test runs under exactly the
// bounds the scan recorded, so its battery is the scan's battery.
export function createWallActions(files, scan, options = {}) {
    const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const maxFiles = Math.min(options.maxFiles ?? scan.bounds?.maxFiles ?? SCAN_LIMITS.maxFiles, SCAN_LIMITS.maxFiles);
    const walked = sorted.slice(0, maxFiles);
    const discovery = discoverInTree(walked, { includeSource: true });
    const fileMap = new Map(walked.map((f) => [f.path, f.source]));
    const functionsByFile = new Map();
    for (const fn of discovery.functions) {
        if (!functionsByFile.has(fn.file))
            functionsByFile.set(fn.file, []);
        functionsByFile.get(fn.file).push(fn);
    }
    const batteryCap = options.batteryCap ?? scan.bounds?.batteryCap;
    const runner = options.runner;
    const customByKey = new Map();
    let current = scan;
    async function rerun(ref) {
        if (!findScannedFunction(current, ref)) {
            return { ok: false, reason: "That function has no result in this scan to re-test." };
        }
        const record = (functionsByFile.get(ref.file) ?? []).find((f) => f.name === ref.name && f.line === ref.line && f.eligible);
        if (!record) {
            return { ok: false, reason: "That function is not in the tree this session was built from." };
        }
        const outcome = await scanFunction(record, { fileMap, functionsByFile }, {
            batteryCap,
            runner,
            customInputs: customByKey.get(functionKey(ref)) ?? [],
        });
        if (outcome.notScanned) {
            return {
                ok: false,
                reason: outcome.notScanned.detail ?? outcome.notScanned.reason,
                notScanned: outcome.notScanned,
            };
        }
        current = applyFunctionResult(current, outcome.scanned);
        return { ok: true, scan: current, fn: outcome.scanned };
    }
    return {
        // The session's current scan: the scan handed in, replaced by
        // a new object after every successful re-run.
        get scan() {
            return current;
        },
        // The user inputs recorded for one function, in the order
        // they were added (a copy — the session's list is its own).
        customInputs(ref) {
            return [...(customByKey.get(functionKey(ref)) ?? [])];
        },
        // Re-test this function: the identical battery plus its
        // user-added inputs, this function only.
        retestFunction: rerun,
        // Add your own input: record one argument list for the
        // function and re-run it, so the input lands as a tile. If
        // the re-run cannot complete, the input is rolled back out —
        // the session never claims an input it did not run.
        async addOwnInput(ref, args) {
            if (!Array.isArray(args))
                throw new TypeError("args must be a list of arguments");
            const key = functionKey(ref);
            const list = customByKey.get(key) ?? [];
            list.push([...args]);
            customByKey.set(key, list);
            const outcome = await rerun(ref);
            if (!outcome.ok)
                list.pop();
            return outcome;
        },
        // Copy result: the §6.7 sharing text for the function's
        // current entry, or null when the scan has no result for it.
        copyResult(ref) {
            const fn = findScannedFunction(current, ref);
            return fn ? copyResultText(fn) : null;
        },
    };
}
