// Proof-wall rendering for repo scan results.
//
// Turns one scan result — the object src/scan/scan.js produces —
// into the results wall: the repo summary block, then the
// per-function wall grouped by file, with skipped and not-yet-
// tested functions listed alongside what was tested. It follows
// the repo-scan flow draft (§5–§6):
// the tile is the demo wall's tile (render.js), unchanged;
// this module adds the summary block, grouping, ordering, filters
// and the outcome states around it.
//
// Like render.js, this module has no Node and no DOM dependency:
// it turns data into HTML text, so the same rendering is exercised
// in tests and shown in the browser, and the page can re-render
// with different filter / search / sort options or stream tiles
// in live as a scan lands. Every user-facing string comes from
// copy.js — this module decides structure, not wording.
//
// The wall renders exactly what the scan recorded. Two fields the
// design's tile anatomy names — a "why it matters" sentence and a
// suggested guard — are not in the scan result; a tile shows them
// when its row carries them and omits them when it does not.
import { escapeHtml, renderRow } from "./render.js";
import * as copy from "./copy.js";
// ---------------------------------------------------------------------------
// Skip reasons: engine strings -> the design's six (§6.5)
// ---------------------------------------------------------------------------
// The engine (discovery + extractor) states why a function is
// ineligible in its own words ("Network access via fetch",
// "Mutates its input argument (items)"). The wall shows only the
// six plain-language strings in copy.SKIP_REASONS, so the mapping
// is by the construct named, in an order that keeps the specific
// constructs ahead of the general ones. Anything unrecognised
// lands on the last string: the function could not be lifted out
// and tested on its own.
export function skipReasonFor(engineReason) {
    const reason = String(engineReason ?? "");
    if (/math\.random|date\.now|wall clock|new date/i.test(reason)) {
        return copy.SKIP_REASONS.nondeterministic;
    }
    if (/\bdom\b|document/i.test(reason))
        return copy.SKIP_REASONS.dom;
    if (/localstorage|fetch|network|filesystem|require\('fs'\)|database/i.test(reason)) {
        return copy.SKIP_REASONS.io;
    }
    if (/mutat|module-level|external state|\(this\)/i.test(reason)) {
        return copy.SKIP_REASONS.state;
    }
    if (/not javascript|another language/i.test(reason)) {
        return copy.SKIP_REASONS.notJavaScript;
    }
    return copy.SKIP_REASONS.unsupported;
}
// A not-scanned entry's line: functions the bounds or the time
// limit left behind are "not yet tested"; functions the scan
// attempted but could not finish are "couldn't be tested", with
// the reason in plain language (§4.4, §6.5).
export function notScannedLine(entry) {
    if (entry.reason === "timed out in sandbox")
        return copy.COULDNT_BE_TESTED_TIMED_OUT;
    if (entry.reason === "extraction/execution error")
        return copy.COULDNT_BE_TESTED_ERRORED;
    return copy.NOT_YET_TESTED;
}
// ---------------------------------------------------------------------------
// Entries, grouping, ordering, filtering
// ---------------------------------------------------------------------------
// One wall entry per discovered function, in exactly one kind —
// the same accounting the scan reconciles (S4/S5).
export function wallEntries(scan) {
    const entries = [];
    for (const fn of scan.scanned) {
        entries.push({ kind: fn.summary.assumptionsBroke > 0 ? "broke" : "held", fn });
    }
    for (const fn of scan.ineligible)
        entries.push({ kind: "skipped", fn });
    for (const fn of scan.notScanned)
        entries.push({ kind: "not-tested", fn });
    return entries;
}
// Filter chip counts (§6.6): counts are functions, not tiles.
export function filterCounts(scan) {
    const counts = { all: 0, broke: 0, held: 0, skipped: 0, "not-tested": 0 };
    for (const entry of wallEntries(scan)) {
        counts.all += 1;
        counts[entry.kind] += 1;
    }
    return counts;
}
const GROUP_RANK = { broke: 0, held: 1, "not-tested": 2, skipped: 3 };
// Group entries by file (§6.2), functions in source order within
// a file. Default order (§6.3): files containing a function whose
// assumptions did not hold first, then files with held functions,
// then not-yet-tested, then skipped-only — ties in path order.
// sort: "file" restores plain path order throughout.
export function buildGroups(entries, sort = "failures") {
    const byFile = new Map();
    for (const entry of entries) {
        if (!byFile.has(entry.fn.file))
            byFile.set(entry.fn.file, []);
        byFile.get(entry.fn.file).push(entry);
    }
    const groups = [...byFile.entries()].map(([file, members]) => {
        members.sort((a, b) => a.fn.line - b.fn.line);
        const rank = Math.min(...members.map((entry) => GROUP_RANK[entry.kind]));
        return { file, entries: members, rank };
    });
    groups.sort((a, b) => {
        if (sort !== "file" && a.rank !== b.rank)
            return a.rank - b.rank;
        return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
    });
    return groups;
}
function entryMatches(entry, filter, query) {
    if (filter && filter !== "all" && entry.kind !== filter)
        return false;
    if (query) {
        const q = query.toLowerCase();
        const inName = entry.fn.name.toLowerCase().includes(q);
        const inFile = entry.fn.file.toLowerCase().includes(q);
        if (!inName && !inFile)
            return false;
    }
    return true;
}
// ---------------------------------------------------------------------------
// Tiles and function blocks
// ---------------------------------------------------------------------------
// One tile. The final tile is the demo wall's tile (renderRow);
// a row carrying a guard or a why-it-matters sentence gets those
// blocks inside the same tile (§6.4). In pending mode the tile is
// the neutral shell the live page flips from (§4.1 phase 3).
export function renderScanTile(row, options = {}) {
    if (options.pending) {
        return (`<article class="tile pending">` +
            (row.input ? `<div class="io">${escapeHtml(row.input)} <span class="arr">&rarr;</span></div>` : "") +
            `<div class="out">not run yet</div>` +
            `<div class="st"><span class="dot"></span>Not run yet</div>` +
            `</article>`);
    }
    let tile = renderRow(row);
    const extra = [];
    if (row.why)
        extra.push(`<p class="why">${escapeHtml(row.why)}</p>`);
    if (row.guard) {
        extra.push(`<p class="guard">${copy.GUARD_LABEL} <code>${escapeHtml(row.guard)}</code></p>` +
            `<p class="guard-note">${copy.GUARD_FOLLOW_UP}</p>`);
    }
    if (extra.length)
        tile = tile.replace(/<\/article>$/, extra.join("") + "</article>");
    return tile;
}
export function renderScanTiles(fn, options = {}) {
    return fn.rows.map((row) => renderScanTile(row, options)).join("");
}
function sourceRef(fn) {
    return `${fn.file}:${fn.line}`;
}
// The per-function actions (§6.7): three buttons keyed by the
// same identity the tile grid carries, plus the input field the
// first action opens. This module renders them; the engine wiring
// behind them is actions.js — a host page routes a
// click by data-action and data-actions-for, runs the action, and
// re-renders from the scan the action returns. The field takes
// the input as a JSON list of arguments, which parseOwnInput in
// actions.js reads; an input it cannot read runs nothing.
export function renderFunctionActions(fn) {
    const key = escapeHtml(`${fn.file}::${fn.name}::${fn.line}`);
    return (`<div class="fn-actions" data-actions-for="${key}">` +
        `<button type="button" data-action="add-input">${copy.ACTION_ADD_INPUT}</button> ` +
        `<button type="button" data-action="retest">${copy.ACTION_RETEST}</button> ` +
        `<button type="button" data-action="copy-result">${copy.ACTION_COPY_RESULT}</button>` +
        `<form class="fn-own-input" data-own-input-for="${key}" hidden>` +
        `<label>${copy.ACTION_ADD_INPUT} ` +
        `<input type="text" name="own-input" placeholder="${escapeHtml(copy.OWN_INPUT_PLACEHOLDER)}" />` +
        `</label> ` +
        `<button type="submit">${copy.OWN_INPUT_RUN}</button>` +
        `</form>` +
        `</div>`);
}
// A scanned function: a row carrying its own summary line (§6.1),
// expanding to its tile grid and its per-function actions (§6.7).
// Functions with a tile that did not hold start expanded; fully
// held functions start collapsed (§5.2/§5.4). In pending (live)
// mode everything starts expanded so the flips are visible as
// they land, and the actions are held back — there is no finished
// result to act on yet.
export function renderScanFunction(fn, options = {}) {
    const status = fn.summary.assumptionsBroke > 0 ? "broke" : "held";
    const open = options.pending || status === "broke" ? " open" : "";
    const key = escapeHtml(`${fn.file}::${fn.name}::${fn.line}`);
    return (`<details class="function ${status}" data-status="${status}"${open}>` +
        `<summary>` +
        `<span class="fn-name">${escapeHtml(fn.name)}</span>` +
        `<span class="fn-line">: ${escapeHtml(copy.functionLine(fn))}</span> ` +
        `<span class="fn-source">${escapeHtml(sourceRef(fn))}</span>` +
        `</summary>` +
        `<div class="wall" data-wall-for="${key}">${renderScanTiles(fn, options)}</div>` +
        (options.pending ? "" : renderFunctionActions(fn)) +
        `</details>`);
}
// A skipped function row: name, source, and the mapped plain-
// language reason (§6.5).
export function renderSkippedFunction(fn) {
    return (`<div class="fn-row skipped">` +
        `<span class="fn-name">${escapeHtml(fn.name)}</span> ` +
        `<span class="fn-source">${escapeHtml(sourceRef(fn))}</span> ` +
        `<span class="skip-reason">${escapeHtml(skipReasonFor(fn.reason))}</span>` +
        `</div>`);
}
// A not-yet-tested / couldn't-be-tested function row (§6.5).
export function renderNotScannedFunction(fn) {
    return (`<div class="fn-row not-tested">` +
        `<span class="fn-name">${escapeHtml(fn.name)}</span> ` +
        `<span class="fn-source">${escapeHtml(sourceRef(fn))}</span> ` +
        `<span class="skip-reason">${escapeHtml(notScannedLine(fn))}</span>` +
        `</div>`);
}
function renderEntry(entry, options) {
    if (entry.kind === "skipped")
        return renderSkippedFunction(entry.fn);
    if (entry.kind === "not-tested")
        return renderNotScannedFunction(entry.fn);
    return renderScanFunction(entry.fn, options);
}
// ---------------------------------------------------------------------------
// The summary block (§5.1) and its outcome states (§5.2–§5.5)
// ---------------------------------------------------------------------------
export function renderScanSummary(scan) {
    if (scan.state === "failed") {
        return (`<section class="scan-summary scan-failed">` +
            `<p class="scan-failure">${escapeHtml(scan.failure ?? "This scan did not finish.")}</p>` +
            `</section>`);
    }
    if (scan.state === "no testable functions found") {
        const reasons = copy.NO_TESTABLE_REASONS.map((r) => `<li>${escapeHtml(r)}</li>`).join("");
        return (`<section class="scan-summary no-testable">` +
            `<h2>${escapeHtml(copy.noTestableHeading(scan))}</h2>` +
            `<p>${escapeHtml(copy.NO_TESTABLE_BODY)}</p>` +
            `<ul>${reasons}</ul>` +
            `<p>${escapeHtml(copy.noTestableSeenLine(scan))}</p>` +
            `<p class="counts">${escapeHtml(copy.countLine(scan))}</p>` +
            `<p class="accounting">${escapeHtml(copy.filesLine(scan))}</p>` +
            `<p class="disclaimer">${escapeHtml(copy.DISCLAIMER)}</p>` +
            `</section>`);
    }
    const parts = [`<section class="scan-summary">`];
    parts.push(`<p class="scan-repo">${escapeHtml(scan.label)}</p>`);
    if (scan.scannedAt) {
        parts.push(`<p class="scan-when">Last scanned ${escapeHtml(scan.scannedAt)}.</p>`);
    }
    if (scan.partial)
        parts.push(`<p class="partial-banner">${copy.PARTIAL_BANNER}</p>`);
    parts.push(`<p class="summary" role="status">${escapeHtml(copy.summarySentence(scan))}</p>`);
    parts.push(`<p class="counts">${escapeHtml(copy.countLine(scan))}</p>`);
    parts.push(`<p class="accounting">${escapeHtml(copy.filesLine(scan))}</p>`);
    if (scan.partial) {
        parts.push(`<p class="lead">${escapeHtml(copy.partialExplanation(scan))}</p>`);
        parts.push(`<p class="lead">${escapeHtml(copy.PARTIAL_RESCAN_HINT)}</p>`);
    }
    else if (scan.totals.assumptionsBroke > 0) {
        parts.push(`<p class="lead">${escapeHtml(copy.failuresLead(scan))}</p>`);
        const anyGuard = scan.scanned.some((fn) => fn.rows.some((row) => row.guard));
        if (anyGuard) {
            parts.push(`<p class="lead">${escapeHtml(copy.NEXT_STEP_WITH_GUARDS)}</p>`);
        }
    }
    else if (scan.counts.scanned > 0) {
        parts.push(`<p class="lead">${escapeHtml(copy.allHeldLead(scan))}</p>`);
        parts.push(`<p class="lead">${escapeHtml(copy.allHeldFollowOn(scan))}</p>`);
    }
    parts.push(`<p class="disclaimer">${escapeHtml(copy.DISCLAIMER)}</p>`);
    parts.push(`</section>`);
    return parts.join("");
}
// The filter chips (§6.6), with live counts of functions.
export function renderFilterChips(scan, active = "all") {
    const counts = filterCounts(scan);
    const buttons = copy.FILTERS.map(({ id, label }) => {
        const current = id === active ? ` aria-pressed="true"` : ` aria-pressed="false"`;
        return (`<button type="button" class="chip" data-filter="${id}"${current}>` +
            `${escapeHtml(label)} <span class="chip-count">${counts[id]}</span></button>`);
    }).join("");
    return `<div class="chips" role="group" aria-label="Filter functions">${buttons}</div>`;
}
// ---------------------------------------------------------------------------
// The whole wall
// ---------------------------------------------------------------------------
// Options: filter ("all" | "broke" | "held" | "skipped" |
// "not-tested"), query (function name / file path search),
// sort ("failures" | "file"), pending (render tiles as neutral
// shells for the live page to flip).
export function renderScanWall(scan, options = {}) {
    const summary = renderScanSummary(scan);
    if (scan.state === "failed")
        return summary;
    const filter = options.filter ?? "all";
    const query = (options.query ?? "").trim();
    const sort = options.sort ?? "failures";
    const narrowing = filter !== "all" || query !== "";
    // The no-testable-functions state shows its skipped list in
    // full — the list is the result (§5.3) — so filters and search
    // do not narrow it.
    const entries = wallEntries(scan).filter((entry) => scan.state === "no testable functions found"
        ? entry.kind === "skipped"
        : entryMatches(entry, filter, query));
    const parts = [summary];
    if (narrowing && scan.state !== "no testable functions found") {
        parts.push(`<p class="showing">${escapeHtml(copy.showingLine(entries.length, scan.counts.discovered))}</p>`);
    }
    if (entries.length === 0) {
        parts.push(`<p class="no-matches">${escapeHtml(query ? copy.noMatchesLine(query) : copy.NO_FUNCTIONS_IN_GROUP)}</p>`);
        return parts.join("");
    }
    for (const group of buildGroups(entries, sort)) {
        parts.push(`<section class="file-group"><h3 class="file-name">${escapeHtml(group.file)}</h3>`);
        for (const entry of group.entries)
            parts.push(renderEntry(entry, options));
        parts.push(`</section>`);
    }
    return parts.join("");
}
