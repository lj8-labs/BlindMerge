// The PR proof check: run the engine over a PR's changed
// pure functions and judge the outcome.
//
// Implements §5.2–§5.3 of the v1 acceptance criteria:
//
//   - PASS (check conclusion "success", P5): at least one changed
//     function was eligible and fully checked, and every assumption
//     held on every executed input, with nothing errored, timed out
//     or left unexecuted.
//   - FAIL (conclusion "failure", P6): at least one checked
//     function has at least one assumption that did not hold —
//     including an input that threw where the assumption required
//     it not to, and a sandbox timeout on a battery input, which
//     the runner records as a broke row. One broke assumption fails
//     the whole check.
//   - NO VERDICT (conclusion "neutral", P7): the PR changes no
//     eligible functions, or the engine could not complete the
//     check, or the changed-function bound (P9) left changed
//     functions unexamined and nothing already failed. A result
//     where nothing was tested is never a pass, and an error in
//     the tooling is never reported as a failure of the code.
//
// Bounds (P9/P10): at most 50 changed eligible functions are
// checked per run, in deterministic order (file path, then source
// order). The rest are listed as not checked. Per-function bounds
// are the scan's own: the battery cap and the sandbox limits.
//
// Eligibility and execution are the engine's own, reused — the
// extractor's classification via discovery (D5), the battery,
// the sandbox and the scan's execution
// context, so a function is checked in a PR exactly as
// it would be in a repo scan. Guard suggestions are
// attached to broke assumptions as text only; they never change
// the outcome and are never applied to anyone's code.
//
// Everything in the judgement is a deterministic rule. No model
// call is made anywhere in this path.
import { buildExecutionSource, scanSummaryLine, realmStrippedDetail, harnessFailureDetail, baselineCallDetail } from "../scan/scan.js";
import { defaultAdapter } from "../language/adapter.js";
export const PR_LIMITS = Object.freeze({ maxChangedFunctions: 50 });
export const OUTCOME = Object.freeze({
    success: "success",
    failure: "failure",
    neutral: "neutral",
});
// The not-checked reasons a PR result can carry, verbatim. An
// entry's `reason` is always one of these shapes; a plainer detail,
// where one helps, travels separately as `detail`.
export const NOT_CHECKED = Object.freeze({
    bound: "not checked: PR check bound reached",
    error: "not checked: the check could not run this function",
    timedOut: "not checked: timed out in sandbox",
});
function byFileThenLine(a, b) {
    if (a.file !== b.file)
        return a.file < b.file ? -1 : 1;
    return (a.line ?? 0) - (b.line ?? 0);
}
// Check the changed functions of one PR.
//
// Input:
//   changed     the changed list from findChangedFunctions (head
//               discovery entries with `change` set).
//   notChanged  the notChanged list from findChangedFunctions
//               (removed / moved entries) — carried through into
//               the result's not-checked list untouched.
//   headFiles   [{ path, source }] for the head tree, used to build
//               each function's execution context the way a scan
//               does. Only the changed files are strictly needed;
//               more of the tree gives more context, never less.
//   options     { maxFunctions, batteryCap, runner, adapter } —
//               the adapter is the language adapter every stage
//               of the check goes through; the default adapter
//               when unnamed
//
// Output: a PR check result —
//   outcome / conclusion   "success" | "failure" | "neutral"
//   outcomeReason          plain language, always set for neutral
//   partial                true when the bound left functions out
//   totals                 { inputs, assumptionsTested,
//                            assumptionsHeld, assumptionsBroke }
//   summaryLine            the permitted aggregate phrasing, or
//                          null when nothing was tested
//   checked                per-function results (see below)
//   notChecked             every changed function that was not
//                          checked, with its reason — the result
//                          reconciles: changed = checked +
//                          notChecked (removed/moved entries are
//                          counted on the notChecked side)
//   reconciliation         { changed, checked, notChecked, ok }
//
// Each checked entry: { name, file, line, summary, summaryLine,
// assumptions: [{ id, assumption, held }], broke: [{ assumptionId,
// assumption, input, output, outcome, guard|null }], rows }.
export async function checkChangedFunctions({ changed, notChanged = [], headFiles = [] }, options = {}) {
    const maxFunctions = Math.min(options.maxFunctions ?? PR_LIMITS.maxChangedFunctions, PR_LIMITS.maxChangedFunctions);
    const adapter = options.adapter ?? defaultAdapter;
    const batteryCap = options.batteryCap ?? adapter.batteryCap;
    const ordered = [...changed].sort(byFileThenLine);
    const eligible = ordered.filter((fn) => fn.eligible);
    const notChecked = [];
    // Ineligible changed functions are listed with discovery's
    // plain-language reason and play no part in the judgement (P4).
    for (const fn of ordered) {
        if (!fn.eligible) {
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: fn.reason ?? "can't test this yet",
                kind: "ineligible",
            });
        }
    }
    // Removed and moved definitions, carried from detection (P3).
    for (const entry of notChanged) {
        notChecked.push({
            name: entry.name, file: entry.file, ...(entry.toFile ? { toFile: entry.toFile } : {}),
            reason: entry.reason, kind: entry.reason.startsWith("moved") ? "moved" : "removed",
        });
    }
    // Execution context, built exactly as a repo scan builds it:
    // discovery over the head tree with sources attached.
    const discovery = adapter.discoverInTree(headFiles, { includeSource: true });
    const fileMap = new Map(headFiles.map((f) => [f.path, f.source]));
    const functionsByFile = new Map();
    for (const fn of discovery.functions) {
        if (!functionsByFile.has(fn.file))
            functionsByFile.set(fn.file, []);
        functionsByFile.get(fn.file).push(fn);
    }
    const checked = [];
    const totals = { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0, assumptionsBroke: 0 };
    let partial = false;
    let eligibleErrored = false;
    for (let index = 0; index < eligible.length; index += 1) {
        const fn = eligible[index];
        if (index >= maxFunctions) {
            partial = true;
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: NOT_CHECKED.bound, kind: "bound",
            });
            continue;
        }
        const extraction = adapter.extract(fn.source);
        if (!extraction.testable) {
            eligibleErrored = true;
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: NOT_CHECKED.error, kind: "error",
                detail: extraction.rejectionReason ?? "the extractor could not list assumptions for this function",
            });
            continue;
        }
        const battery = adapter.values(fn.source, { extraction, cap: batteryCap });
        if (!battery.testable || battery.total === 0) {
            eligibleErrored = true;
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: NOT_CHECKED.error, kind: "error",
                detail: battery.testable
                    ? "the battery generated no inputs for this function"
                    : (battery.rejectionReason ?? "the battery could not be built for this function"),
            });
            continue;
        }
        const { source: executionSource, support } = buildExecutionSource(fn, { fileMap, functionsByFile });
        // The harness-validity rule is the scan's (src/scan/scan.js):
        // a function the realm cannot run, or whose run the harness
        // itself invalidated, is not checked, and never reported as a
        // broke verdict the run does not support.
        const strippedDetail = realmStrippedDetail(fn, { fileMap, functionsByFile }, support);
        if (strippedDetail) {
            eligibleErrored = true;
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: NOT_CHECKED.error, kind: "error",
                detail: strippedDetail,
            });
            continue;
        }
        const baselineDetail = await baselineCallDetail(executionSource, battery, options.runner ?? {}, support, adapter);
        if (baselineDetail) {
            eligibleErrored = true;
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: NOT_CHECKED.error, kind: "error",
                detail: baselineDetail,
            });
            continue;
        }
        let result;
        try {
            result = await adapter.execute(executionSource, battery.cases, options.runner ?? {});
        }
        catch (err) {
            eligibleErrored = true;
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: NOT_CHECKED.error, kind: "error",
                detail: `execution stopped: ${err && err.message ? err.message : String(err)}`,
            });
            continue;
        }
        if (result.rejected) {
            eligibleErrored = true;
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: NOT_CHECKED.error, kind: "error",
                detail: result.rejectionReason ?? "the runner turned this function away",
            });
            continue;
        }
        if (result.rows.length > 0 &&
            result.rows.every((row) => row.outcome === "timed-out" || row.outcome === "limit-exceeded")) {
            // A function whose every input ran past the sandbox limits
            // was not fully checked; the scan records the same case as
            // not scanned (S4). It is not a checked function and not, on
            // its own, a broke result for the whole function — the
            // per-input timeout rule in P6 applies to a timeout among
            // executed rows of a checked function, below.
            eligibleErrored = true;
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: NOT_CHECKED.timedOut, kind: "error",
                detail: "no input finished executing inside the sandbox limits",
            });
            continue;
        }
        const harnessDetail = harnessFailureDetail(result, support);
        if (harnessDetail) {
            eligibleErrored = true;
            notChecked.push({
                name: fn.name, file: fn.file, line: fn.line,
                reason: NOT_CHECKED.error, kind: "error",
                detail: harnessDetail,
            });
            continue;
        }
        // Per-assumption results, in battery order: an assumption held
        // only when every row that tested it held.
        const assumptions = [];
        const byId = new Map();
        for (const testCase of battery.cases) {
            if (!byId.has(testCase.id)) {
                const entry = { id: testCase.id, assumption: testCase.assumption, held: true };
                byId.set(testCase.id, entry);
                assumptions.push(entry);
            }
        }
        const broke = [];
        const brokeById = new Map();
        for (const row of result.rows) {
            const entry = byId.get(row.caseId);
            if (entry && row.status !== "held") {
                entry.held = false;
                if (!brokeById.has(row.caseId)) {
                    const detail = {
                        assumptionId: row.caseId, assumption: row.assumption,
                        input: row.input, output: row.output, outcome: row.outcome, guard: null,
                    };
                    brokeById.set(row.caseId, detail);
                    broke.push(detail);
                }
            }
        }
        // Guard suggestions for the broke assumptions (M4):
        // text only, attached after the outcome is already decided.
        try {
            const suggestions = adapter.guard(fn.source, result, { battery, extraction });
            const guardById = new Map(suggestions.suggestions.map((s) => [s.assumptionId, s.guard]));
            for (const detail of broke) {
                if (guardById.has(detail.assumptionId))
                    detail.guard = guardById.get(detail.assumptionId);
            }
        }
        catch {
            // A suggestion that cannot be built is simply absent; it
            // never changes the result above.
        }
        const summary = {
            inputs: result.summary.inputs,
            assumptionsTested: result.summary.assumptionsTested,
            assumptionsHeld: result.summary.assumptionsHeld,
            assumptionsBroke: result.summary.assumptionsTested - result.summary.assumptionsHeld,
        };
        totals.inputs += summary.inputs;
        totals.assumptionsTested += summary.assumptionsTested;
        totals.assumptionsHeld += summary.assumptionsHeld;
        totals.assumptionsBroke += summary.assumptionsBroke;
        checked.push({
            name: fn.name, file: fn.file, line: fn.line,
            battery: { cap: battery.cap, total: battery.total, truncated: battery.truncated },
            assumptions, broke,
            rows: result.rows.map((row) => ({
                caseId: row.caseId, assumption: row.assumption, input: row.input,
                status: row.status, outcome: row.outcome, output: row.output,
            })),
            summary,
            summaryLine: scanSummaryLine(summary),
            support,
        });
    }
    // Keep the not-checked list in the same deterministic order as
    // everything else: file, then line (removed/moved entries carry
    // no head line, so they sort by name within their file).
    notChecked.sort((a, b) => {
        if (a.file !== b.file)
            return a.file < b.file ? -1 : 1;
        const lineDiff = (a.line ?? 0) - (b.line ?? 0);
        if (lineDiff !== 0)
            return lineDiff;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    // The judgement (P5–P7, P9). A broke assumption anywhere fails
    // the check, even when the run is also partial. Otherwise a
    // partial or errored run cannot pass: it has no verdict.
    let outcome;
    let outcomeReason = null;
    if (checked.some((fn) => fn.summary.assumptionsBroke > 0)) {
        outcome = OUTCOME.failure;
    }
    else if (checked.length === 0 && eligible.length === 0) {
        outcome = OUTCOME.neutral;
        outcomeReason = ordered.length === 0 && notChanged.length === 0
            ? "no functions changed in this PR, so nothing was tested"
            : "no changed function in this PR can be tested. Each one is listed below with its reason, so nothing was tested";
    }
    else if (checked.length === 0) {
        outcome = OUTCOME.neutral;
        outcomeReason = "the check could not run any changed function to completion. Each one is listed below with its reason, so nothing was tested";
    }
    else if (partial) {
        outcome = OUTCOME.neutral;
        outcomeReason = "this check is partial: the PR check bound left some changed functions unexamined, listed below";
    }
    else if (eligibleErrored) {
        outcome = OUTCOME.neutral;
        outcomeReason = "the check did not complete for every changed function. The ones it could not run are listed below";
    }
    else {
        outcome = OUTCOME.success;
    }
    const reconciliation = {
        changed: ordered.length + notChanged.length,
        checked: checked.length,
        notChecked: notChecked.length,
        ok: checked.length + notChecked.length === ordered.length + notChanged.length,
    };
    return {
        outcome,
        conclusion: outcome,
        outcomeReason,
        partial,
        totals,
        summaryLine: checked.length > 0 && totals.inputs > 0 ? scanSummaryLine(totals) : null,
        checked,
        notChecked,
        reconciliation,
        bounds: { maxChangedFunctions: maxFunctions, batteryCap },
    };
}
// Judge a check that could not even start — a read failure or an
// unexpected error in the tooling (P7, second case). Always NO
// VERDICT, with the reason in plain language; never a pass and
// never a failure of the code under review.
export function couldNotRunResult(detail) {
    return {
        outcome: OUTCOME.neutral,
        conclusion: OUTCOME.neutral,
        outcomeReason: `BlindMerge could not test this PR: ${detail}. Nothing in this PR was tested, and this result says nothing about the code in it.`,
        partial: false,
        totals: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0, assumptionsBroke: 0 },
        summaryLine: null,
        checked: [],
        notChecked: [],
        reconciliation: { changed: 0, checked: 0, notChecked: 0, ok: true },
        bounds: { maxChangedFunctions: PR_LIMITS.maxChangedFunctions, batteryCap: defaultAdapter.batteryCap },
        couldNotRun: true,
    };
}
