// The held wall for a PR check.
//
// A scan's wall is held as a results record in the service
// repo's Actions artefact store, keyed by repo and commit
// (src/hosted/hosted.js: scanIdFor, readHeldScan), and the scan
// page opens it again from /scan?repo=...&sha=... under the
// approved section 11 model. A PR check's wall is held in
// exactly the same way, against the PR's repo and head commit:
// the workflow's execute job writes the record this module
// builds, under the same derived artefact name, and the summary
// comment's Full results line links to the same /scan address.
//
// The wall page renders a scan-shaped object (src/wall/
// scan-wall.js), so this module converts a PR check result into
// that shape, honestly:
//   - checked functions become the wall's tested functions.
//     Their per-row guard suggestions travel on the broke
//     details in a PR result; here they are placed on the rows
//     they belong to, which is where the wall shows them.
//   - ineligible changed functions become the wall's skipped
//     functions, with discovery's reason, which the wall maps
//     to its plain-language skip strings as it does for a scan.
//   - bound, errored and timed-out functions become the wall's
//     not-tested functions, with their reasons translated into
//     the scan's frozen NOT_SCANNED vocabulary, so the wall's
//     lines and the record's counts-only metrics both read them
//     the way they read a scan's.
//   - a function moved with an unchanged definition is listed
//     as not tested in this run, which is true of this check.
//   - a removed function is not listed at all: it has no state
//     at the head commit for a wall to show. The summary comment
//     remains the complete accounting of the PR; it lists
//     removed functions by name, as it always has.
//   - the outcome maps onto the wall's states: a judged check
//     (pass or fail) is "complete", a partial check is
//     "partial", a check that found nothing testable is the
//     wall's no-testable-functions state, and a check that could
//     not run is "failed" with the reason as its failure text,
//     and the wall never dresses any of those up as a result they
//     are not.
//
// filesWalked is the count of JavaScript files the check read
// at the PR head (the trees are read whole, as the API path
// reads them); the caller supplies it because the result itself
// does not carry it.
import { NOT_SCANNED } from "../scan/scan.js";
import { NOT_CHECKED } from "./check.js";
import { resultsRecord } from "../hosted/hosted.js";
// The address of one held wall on the BlindMerge website. The
// site base is the deployment's own address (the webhook passes
// the host it was called on through the workflow dispatch); with
// no site base there is no link to give, and the caller keeps
// the comment's existing full-results wording instead.
export function wallUrlFor(siteUrl, repo, sha) {
    if (typeof siteUrl !== "string" || !siteUrl.trim())
        return null;
    const base = siteUrl.trim().replace(/\/+$/, "");
    return `${base}/scan?repo=${encodeURIComponent(repo)}&sha=${encodeURIComponent(sha)}`;
}
// The Full results reference for a comment whose run's wall is
// held on the website: a plain statement carrying the link.
export function wallRefForWall(wallUrl) {
    return `the full wall for this PR is on the BlindMerge website: ${wallUrl}`;
}
function wallNotScannedReason(entry) {
    if (entry.reason === NOT_CHECKED.timedOut)
        return NOT_SCANNED.timedOut;
    if (entry.kind === "error")
        return NOT_SCANNED.error;
    return NOT_SCANNED.bound;
}
export function prCheckWallScan(result, { repo, sha, filesWalked = 0 } = {}) {
    const scanned = (result.checked ?? []).map((fn) => {
        const guardByCase = new Map();
        for (const detail of fn.broke ?? []) {
            if (detail.guard)
                guardByCase.set(detail.assumptionId, detail.guard);
        }
        if (guardByCase.size === 0)
            return fn;
        return {
            ...fn,
            rows: (fn.rows ?? []).map((row) => guardByCase.has(row.caseId) ? { ...row, guard: guardByCase.get(row.caseId) } : row),
        };
    });
    const ineligible = [];
    const notScanned = [];
    for (const entry of result.notChecked ?? []) {
        const base = {
            name: entry.name, file: entry.file, line: entry.line ?? 0,
        };
        if (entry.kind === "ineligible") {
            ineligible.push({ ...base, reason: entry.reason });
        }
        else if (entry.kind === "removed") {
            // No head state to show; see the module header.
            continue;
        }
        else {
            notScanned.push({ ...base, reason: wallNotScannedReason(entry) });
        }
    }
    let state;
    let failure = null;
    if (result.couldNotRun) {
        state = "failed";
        failure = result.outcomeReason;
    }
    else if (scanned.length === 0) {
        state = "no testable functions found";
    }
    else if (result.partial) {
        state = "partial";
    }
    else {
        state = "complete";
    }
    const counts = {
        discovered: scanned.length + ineligible.length + notScanned.length,
        eligible: scanned.length + notScanned.length,
        ineligible: ineligible.length,
        scanned: scanned.length,
        notScanned: notScanned.length,
        anonymousCallbacks: 0,
    };
    return {
        repo,
        sha,
        label: `${repo} @ ${sha}`,
        state,
        complete: state === "complete" || state === "no testable functions found",
        partial: state === "partial",
        partialReasons: state === "partial" ? [NOT_SCANNED.bound] : [],
        ...(failure ? { failure } : {}),
        bounds: result.bounds ?? null,
        files: {
            walked: filesWalked,
            scanned: filesWalked,
            skipped: [],
            skippedByCategory: {},
            notWalked: 0,
        },
        counts,
        totals: result.totals,
        summaryLine: result.summaryLine ?? null,
        scanned,
        ineligible,
        notScanned,
    };
}
// The held record for one PR check: the same record shape a
// scan is held as (src/hosted/hosted.js resultsRecord: scan ID
// derived from repo and commit, counts-only metrics derived
// from the wall), marked as a PR check's record and carrying
// the PR number it belongs to. readHeldScan verifies a record
// names the repo and commit it was asked for before showing it;
// this record names the PR's repo and head commit, so the wall
// opens at /scan?repo=...&sha=<head> exactly like a scan's.
export function prCheckResultsRecord(result, context, completedAt, options = {}) {
    const scan = prCheckWallScan(result, context);
    const record = resultsRecord(scan, completedAt, options);
    return { ...record, kind: "pr-check", prNumber: context.prNumber };
}
