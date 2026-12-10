// Launch-readiness metrics for the hosted service.
//
// What governs here is the launch-readiness metric list below.
// An earlier draft of the list was written for the
// paste-a-function proof shape: it assumes a
// persistent per-user ID, per-row user judgements ("new to me" /
// dismissal taps) and guard re-run linkage. The hosted shape is a
// repo scan with no signup and no user record anywhere, and the
// list forbids any metric that requires signup, so the draft's per-user
// metrics (proofs per user per week, 7-day return rate, unknown-
// failure rate, dismissal rate, guard-verified rate) are NOT
// recorded here; there is no honest counts-only way to derive them
// from a scan record, and inventing a user identity to get them
// would break the no-signup rule. What the list names for
// this shape is recorded, from the first hosted scan onward:
//
//   - scans started / completed (started: see below; completed:
//     one results record per scan that produced a wall)
//   - time to first completed scan (per-scan completion time,
//     aggregated below: the first completed scan's time, plus the
//     median / p90 over a cohort)
//   - % of scans finding at least one assumption that did not hold
//   - % of functions skipped by reason
//   - guard-suggestion copy rate where observable (it is not —
//     see the guard fields below)
//   - partial-scan rate
//
// Counts only. A metrics summary is derived from a scan result by
// dropping everything except numbers, fixed-vocabulary keys and
// timestamps: no function names, no file paths, no inputs, no
// outputs, no source, no free-text reasons. Ineligible reasons are
// free text in the engine and can embed a caller's identifier
// ("Mutates its input argument (items)"), so they are bucketed
// into the same fixed categories the wall maps them to for display
// (src/wall/scan-wall.js skipReasonFor) before they are counted.
// Not-scanned reasons are counted against the engine's frozen
// NOT_SCANNED vocabulary (src/scan/scan.js); a reason outside it
// falls under a fixed fallback key, so a future engine change
// putting free text in a not-scanned reason cannot flow into a
// held record verbatim. Skipped-file categories are already a
// fixed vocabulary in the engine, so they are counted as-is.
//
// Where the counts live: inside the scan's existing results record
// (src/hosted/hosted.js resultsRecord), which the scan workflow
// already publishes as a GitHub Actions artefact held against the
// repo and commit (§11 Option A). No new store, no new service:
// the held wall IS the metrics record for its scan, and the weekly
// readout (tools/metrics-report.js) aggregates held records.
//
// Scans started: a successful dispatch creates exactly one scan
// workflow run, so the started count is the workflow-runs count
// for the scan workflow (countScanStarts in hosted.js reads it).
// Caveat: a manual re-run of an existing scan run also counts
// there, so the number is workflow runs, not distinct dispatches
// — it can only overstate started, never understate it.
// A scan that starts but never produces a record is exactly the
// gap between that count and the completed count — which is why
// started is counted at the dispatch source, not reconstructed
// from records.
//
// Time to a completed scan is measured where the scan runs:
// tools/run-hosted-scan.js stamps its start and the record's
// completion time, and the difference is the scan's duration.
// The landing-page dwell before dispatch is not recorded: the
// browser holds no token and there is no counts-only store it
// could write to in this shape, so no number here pretends to
// include it.
//
// Guard copies: the hosted wall renders suggested guards where a
// row carries one, but no copy event reaches the service — the
// scan page wires no copy reporting, and this module adds none.
// So `guardCopied` is null and `copyObservable` is false, stated
// in every summary and every aggregate, rather than a rate
// computed from nothing. Guard suggestions themselves ARE counted
// from the record (rows carrying a guard), so if copy reporting
// is ever wired, the denominator already exists.
import { NOT_SCANNED } from "../scan/scan.js";
export const METRICS_VERSION = 1;
// The fixed buckets an ineligible (skipped) function's reason is
// counted under. The mapping mirrors the wall's display mapping
// (skipReasonFor in src/wall/scan-wall.js): same constructs, same
// order, machine keys instead of display strings.
export const SKIP_BUCKETS = Object.freeze([
    "nondeterministic",
    "dom",
    "io",
    "state",
    "not-javascript",
    "unsupported",
]);
export function skipBucketFor(engineReason) {
    const reason = String(engineReason ?? "");
    if (/math\.random|date\.now|wall clock|new date/i.test(reason))
        return "nondeterministic";
    if (/\bdom\b|document/i.test(reason))
        return "dom";
    if (/localstorage|fetch|network|filesystem|require\('fs'\)|database/i.test(reason))
        return "io";
    if (/mutat|module-level|external state|\(this\)/i.test(reason))
        return "state";
    if (/not javascript|another language/i.test(reason))
        return "not-javascript";
    return "unsupported";
}
// The fixed vocabulary a not-scanned reason is counted under: the
// engine's frozen NOT_SCANNED reasons, verbatim. A reason outside
// the vocabulary counts under NOT_SCANNED_FALLBACK instead of
// flowing into the held record as-is — the same defensive posture
// as the ineligible path above, so the counts-only guarantee does
// not rest on the engine's vocabulary never changing.
export const NOT_SCANNED_REASONS = Object.freeze(Object.values(NOT_SCANNED));
export const NOT_SCANNED_FALLBACK = "other";
export function notScannedBucketFor(engineReason) {
    const reason = String(engineReason ?? "");
    return NOT_SCANNED_REASONS.includes(reason) ? reason : NOT_SCANNED_FALLBACK;
}
function countBy(items, keyFor) {
    const out = {};
    for (const item of items) {
        const key = keyFor(item);
        out[key] = (out[key] ?? 0) + 1;
    }
    return out;
}
// A scan counts as completed when it produced a wall: every state
// except "failed" (a reconciliation failure is not a result).
// Partial scans are a subset of completed scans, reported
// separately by the aggregate.
export function scanCompleted(scan) {
    return scan.state !== "failed";
}
// The counts-only summary of one scan. `timing` may carry
// durationMs (runner start to record written); when it is absent
// or not a finite non-negative number, durationMs is null — a
// missing duration is recorded as missing, never estimated.
export function summariseScan(scan, timing = {}) {
    const durationMs = typeof timing.durationMs === "number" &&
        Number.isFinite(timing.durationMs) &&
        timing.durationMs >= 0
        ? Math.round(timing.durationMs)
        : null;
    let guardSuggested = 0;
    let rowsBroke = 0;
    for (const fn of scan.scanned ?? []) {
        for (const row of fn.rows ?? []) {
            if (row.status === "broke")
                rowsBroke += 1;
            if (typeof row.guard === "string" && row.guard.length > 0)
                guardSuggested += 1;
        }
    }
    return {
        version: METRICS_VERSION,
        state: scan.state,
        completed: scanCompleted(scan),
        partial: scan.partial === true,
        durationMs,
        inputs: scan.totals?.inputs ?? 0,
        assumptionsTested: scan.totals?.assumptionsTested ?? 0,
        assumptionsHeld: scan.totals?.assumptionsHeld ?? 0,
        assumptionsBroke: scan.totals?.assumptionsBroke ?? 0,
        foundAssumptionThatDidNotHold: (scan.totals?.assumptionsBroke ?? 0) > 0,
        functions: {
            discovered: scan.counts?.discovered ?? 0,
            eligible: scan.counts?.eligible ?? 0,
            scanned: scan.counts?.scanned ?? 0,
            ineligible: scan.counts?.ineligible ?? 0,
            notScanned: scan.counts?.notScanned ?? 0,
        },
        ineligibleByReason: countBy(scan.ineligible ?? [], (fn) => skipBucketFor(fn.reason)),
        notScannedByReason: countBy(scan.notScanned ?? [], (fn) => notScannedBucketFor(fn.reason)),
        filesSkippedByCategory: { ...(scan.files?.skippedByCategory ?? {}) },
        guards: {
            suggested: guardSuggested,
            rowsBroke,
            copied: null,
            copyObservable: false,
        },
    };
}
function rate(numerator, denominator) {
    return denominator > 0 ? numerator / denominator : null;
}
function median(values) {
    if (values.length === 0)
        return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function p90(values) {
    if (values.length === 0)
        return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)];
}
function mergeCounts(target, source) {
    for (const [key, value] of Object.entries(source ?? {})) {
        target[key] = (target[key] ?? 0) + value;
    }
}
// Aggregate the metrics summaries of held records into the
// readout. Every rate carries its denominator alongside it (the
// rule: no percentage without its denominator).
// `records` are results records ({ metrics, completedAt, ... });
// records written before instrumentation have no metrics and are
// counted as such, never silently included. `options.scansStarted`
// is the dispatch-side count (countScanStarts); without it the
// started count is null, not guessed from the records.
export function aggregateMetrics(records, options = {}) {
    const summaries = [];
    let recordsWithoutMetrics = 0;
    for (const record of records) {
        if (record && record.metrics)
            summaries.push(record.metrics);
        else
            recordsWithoutMetrics += 1;
    }
    const completed = summaries.filter((m) => m.completed);
    const partial = completed.filter((m) => m.partial);
    const withBroke = completed.filter((m) => m.foundAssumptionThatDidNotHold);
    const durations = completed
        .map((m) => m.durationMs)
        .filter((d) => typeof d === "number");
    const ineligibleByReason = {};
    const notScannedByReason = {};
    const filesSkippedByCategory = {};
    let discovered = 0;
    let skippedFunctions = 0;
    let guardSuggested = 0;
    // Content counts aggregate over completed scans only: a failed
    // scan is not a result, so its functions and rows count nowhere
    // except the failed tally above.
    for (const m of completed) {
        mergeCounts(ineligibleByReason, m.ineligibleByReason);
        mergeCounts(notScannedByReason, m.notScannedByReason);
        mergeCounts(filesSkippedByCategory, m.filesSkippedByCategory);
        discovered += m.functions.discovered;
        skippedFunctions += m.functions.ineligible + m.functions.notScanned;
        guardSuggested += m.guards.suggested;
    }
    const skippedByReason = {};
    for (const bucket of Object.keys(ineligibleByReason)) {
        skippedByReason[bucket] = {
            count: ineligibleByReason[bucket],
            rateOfDiscovered: rate(ineligibleByReason[bucket], discovered),
        };
    }
    for (const reason of Object.keys(notScannedByReason)) {
        skippedByReason[reason] = {
            count: notScannedByReason[reason],
            rateOfDiscovered: rate(notScannedByReason[reason], discovered),
        };
    }
    // Time to first completed scan: the earliest completed record's
    // own completion time. Records are matched by completedAt, the
    // one timestamp every held record already carries.
    let firstCompleted = null;
    for (const record of records) {
        if (!record?.metrics?.completed)
            continue;
        if (firstCompleted === null || String(record.completedAt) < String(firstCompleted.completedAt)) {
            firstCompleted = record;
        }
    }
    return {
        version: METRICS_VERSION,
        scansStarted: typeof options.scansStarted === "number" ? options.scansStarted : null,
        scansCompleted: completed.length,
        scansFailed: summaries.length - completed.length,
        recordsWithoutMetrics,
        completionRate: rate(completed.length, typeof options.scansStarted === "number" ? options.scansStarted : null),
        partialScans: partial.length,
        partialRate: rate(partial.length, completed.length),
        scansFindingAssumptionThatDidNotHold: withBroke.length,
        brokeRate: rate(withBroke.length, completed.length),
        timeToFirstCompletedScanMs: firstCompleted ? firstCompleted.metrics.durationMs : null,
        scanDurationMs: {
            median: median(durations),
            p90: p90(durations),
            measured: durations.length,
        },
        functionsDiscovered: discovered,
        functionsSkipped: skippedFunctions,
        skippedRate: rate(skippedFunctions, discovered),
        skippedByReason,
        filesSkippedByCategory,
        guards: {
            suggested: guardSuggested,
            copied: null,
            copyObservable: false,
            copyRate: null,
        },
    };
}
