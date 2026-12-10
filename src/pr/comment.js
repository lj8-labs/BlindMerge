// The PR summary comment and the check-run output.
//
// Implements §6 of the v1 acceptance criteria (the comment's
// required contents, M1–M8) and §5.2 P8 (the check's title and
// summary), following the flow and copy in the repo-scan flow
// draft (§7), with one stated
// difference: the acceptance criteria (§6.1) require a comment for
// all three demonstration outcomes, including a PR with nothing
// testable, so this integration always keeps its one comment
// (§5.4 P12) and states the no-verdict reason in it, where the
// draft's default for that case was no comment.
//
// Order of the comment (M1–M8): header with the head SHA and the
// outcome, the aggregate line, per-function results with every
// broke assumption's breaking input and outcome, guard suggestions
// labelled as suggestions, the not-checked list reconciling the
// comment against the diff, the bounds notice when a bound was
// hit, and a reference to the full results. The full per-input
// results live in the check run's detail text (built below) and in
// the wall for the run — the comment is a summary and is not the
// only record (M7).
//
// Language: the only summary claim anywhere here is the count —
// "tested against N inputs, X assumptions held" (extended, never
// replaced, when some broke). The check conclusion words success /
// failure / neutral are GitHub's own check vocabulary; they
// describe the check, never the code.
//
// Size: GitHub refuses a comment body over 65,536 characters and
// check output fields over 65,535 — it does not trim them. Every
// payload built here is held to a 60,000-character budget, trimmed
// by a deterministic ladder that drops held-function detail first,
// red-tile blocks next, and then caps the all-results rows and the
// not-checked entries (keeping each list's existence and its true
// total), with a final line-dropping fallback like
// buildCheckOutput's that guarantees the budget. The ladder never
// drops the header, the aggregate line, the totals table or the
// broke list's existence (see the check-run API spike).
export const COMMENT_MARKER = "<!-- blindmerge-pr-check -->";
export const PAYLOAD_BUDGET = 60000;
export const BROKE_BLOCK_CAP = 10;
const DISCLAIMER = "BlindMerge tests changed pure functions against inputs designed to break what they assume, " +
    "and reports the count. A held assumption survived this run's inputs; it is not a guarantee " +
    "about inputs that weren't run. BlindMerge never edits code.";
// The check title (P8): the aggregate phrasing, or — for a
// no-verdict outcome — a plain statement of the reason, never the
// aggregate phrasing with N = 0 dressed up as a result.
export function checkTitle(result) {
    if (result.outcome === "neutral") {
        if (result.couldNotRun)
            return "BlindMerge: couldn't test this PR";
        if (result.checked.length === 0)
            return "BlindMerge: no testable functions changed in this PR";
        if (result.partial)
            return `BlindMerge: partial check: ${result.summaryLine.replace(/\.$/, "")}`;
        return "BlindMerge: couldn't test every changed function in this PR";
    }
    // The summary line already ends in "N broke" on a failure, so
    // the title does not append a second phrasing of the same count
    // (the flow draft's §7.2 pattern is one or the other, not both).
    return `BlindMerge: ${result.summaryLine.replace(/\.$/, "")}`;
}
function outcomeHeading(result) {
    if (result.outcome === "failure")
        return "Some assumptions didn't hold in this run.";
    if (result.outcome === "success")
        return "Every assumption in this run held.";
    return `No verdict: ${result.outcomeReason}.`;
}
function aggregateLine(result) {
    if (!result.summaryLine)
        return "Nothing was tested in this run.";
    const fns = result.checked.length === 1 ? "1 changed function" : `${result.checked.length} changed functions`;
    return `Tested against ${result.totals.inputs} inputs across ${fns}, ` +
        `${result.totals.assumptionsHeld} of ${result.totals.assumptionsTested} assumptions held` +
        (result.totals.assumptionsBroke > 0 ? `, ${result.totals.assumptionsBroke} didn't hold.` : ".");
}
function totalsTable(result) {
    const lines = [
        "| Function | File | Inputs | Held | Didn't hold |",
        "|---|---|---|---|---|",
    ];
    for (const fn of result.checked) {
        lines.push(`| \`${fn.name}\` | \`${fn.file}\` | ${fn.summary.inputs} | ` +
            `${fn.summary.assumptionsHeld} | ${fn.summary.assumptionsBroke > 0 ? `**${fn.summary.assumptionsBroke}**` : "0"} |`);
    }
    return lines.join("\n");
}
function brokeBlocks(result, cap) {
    const blocks = [];
    let shown = 0;
    let totalBroke = 0;
    for (const fn of result.checked) {
        for (const detail of fn.broke) {
            totalBroke += 1;
            if (shown >= cap)
                continue;
            shown += 1;
            const guard = detail.guard ? `\n  Suggested guard: \`${detail.guard}\`` : "";
            blocks.push(`- **\`${fn.name}\`** · \`${fn.file}\`\n` +
                `  **${detail.assumption}**\n` +
                `  Input: \`${detail.input}\` → ${detail.output}${guard}`);
        }
    }
    if (totalBroke === 0)
        return null;
    let text = `### Didn't hold\n\n${blocks.join("\n")}`;
    if (totalBroke > shown) {
        text += `\n\n${totalBroke} assumptions didn't hold. The first ${shown} are listed above; ` +
            "the full results referenced below have all of them.";
    }
    return text;
}
function allResultsSection(result, includeHeldDetail, maxRows = Infinity) {
    const lines = [];
    let totalRows = 0;
    let shownRows = 0;
    for (const fn of result.checked) {
        const rows = includeHeldDetail
            ? fn.rows
            : fn.rows.filter((row) => row.status !== "held");
        totalRows += rows.length;
        if (shownRows >= maxRows && rows.length > 0)
            continue;
        lines.push(`**\`${fn.name}\`** · \`${fn.file}\` · ${fn.summaryLine}`);
        for (const row of rows) {
            if (shownRows >= maxRows)
                break;
            shownRows += 1;
            lines.push(`- ${row.status === "held" ? "Held" : "Didn't hold"}: ${row.assumption} · \`${row.input}\` → ${row.output}`);
        }
    }
    if (lines.length === 0 && totalRows === 0)
        return null;
    if (totalRows > shownRows) {
        lines.push(`- … ${totalRows - shownRows} more result rows trimmed to fit the comment size limit. ` +
            `The totals above are for the full run (${totalRows} result rows in total); the full results referenced below have all of them.`);
    }
    if (lines.length === 0)
        return null;
    return `<details>\n<summary>All results: every function, every assumption</summary>\n\n` +
        `${lines.join("\n")}\n\n</details>`;
}
function notCheckedSection(result, maxEntries = Infinity) {
    if (result.notChecked.length === 0)
        return null;
    const shown = result.notChecked.slice(0, maxEntries);
    const lines = shown.map((entry) => {
        const moved = entry.toFile ? ` (to \`${entry.toFile}\`)` : "";
        const detail = entry.detail ? `, ${entry.detail}` : "";
        return `- \`${entry.name}\` · \`${entry.file}\`${moved}: ${entry.reason}${detail}`;
    });
    if (result.notChecked.length > shown.length) {
        lines.push(`- … ${result.notChecked.length - shown.length} more entries trimmed to fit the comment size limit. ` +
            `${result.notChecked.length} entries were not checked in total; the full results referenced below have all of them.`);
    }
    return `### Not checked in this PR\n\n${lines.join("\n")}`;
}
function boundsSection(result) {
    if (!result.partial)
        return null;
    return "### Partial check\n\n" +
        "This check is partial: the PR check bound " +
        `(${result.bounds.maxChangedFunctions} changed functions per run) left some changed ` +
        "functions unexamined, listed above. A partial check is never reported as a full one.";
}
// Render the summary comment body. Options:
//   headSha    the PR head SHA this body describes (P12/M1)
//   wallRef    a link or plain statement for the full results (M7)
//   brokeCap   red-tile blocks to include before the size ladder
//   extraNote  a plain note placed after the full-results line,
//              for a fact the line itself refers to (for example
//              that the check run could not be posted)
// The body always carries COMMENT_MARKER so the integration can
// find its one comment again and update it in place.
export function renderPrComment(result, options = {}) {
    const headSha = options.headSha ?? "unknown";
    const wallRef = options.wallRef ??
        "the full per-input results are in the BlindMerge check run's detail on this PR's Checks tab, " +
            "and the same run renders as a wall with `tools/run-pr-check.js`";
    const extraNote = options.extraNote ?? null;
    const build = ({ brokeCap, includeHeldDetail, maxAllRows = Infinity, maxNotChecked = Infinity }) => {
        const parts = [
            `${COMMENT_MARKER}\n## BlindMerge: PR check${result.partial ? " (partial)" : ""}`,
            `Head: \`${headSha}\` · Check conclusion: ${result.conclusion} (GitHub check vocabulary)\n\n${outcomeHeading(result)}`,
            aggregateLine(result),
        ];
        if (result.checked.length > 0)
            parts.push(totalsTable(result));
        const broke = brokeBlocks(result, brokeCap);
        if (result.outcome === "success" && result.checked.length > 0) {
            parts.push("### Nothing broke in this run\n\n" +
                `Every assumption in the ${result.checked.length === 1 ? "changed function" : "changed functions"} held ` +
                `across ${result.totals.inputs} inputs. That covers the inputs that were run, not every possible input.`);
        }
        else if (broke) {
            parts.push(broke);
        }
        const all = allResultsSection(result, includeHeldDetail, maxAllRows);
        if (all)
            parts.push(all);
        const notChecked = notCheckedSection(result, maxNotChecked);
        if (notChecked)
            parts.push(notChecked);
        const bounds = boundsSection(result);
        if (bounds)
            parts.push(bounds);
        parts.push(`Full results: ${wallRef}.`);
        if (extraNote)
            parts.push(`Note: ${extraNote}`);
        parts.push(`---\n${DISCLAIMER}`);
        return parts.join("\n\n");
    };
    // Deterministic size ladder: full detail, then no held-row
    // detail, then fewer red-tile blocks, then none, then capped
    // all-results rows and not-checked entries (each list keeps its
    // existence and its true total). The header, aggregate, table
    // and broke list's existence are never dropped by the ladder.
    const ladder = [
        { brokeCap: options.brokeCap ?? BROKE_BLOCK_CAP, includeHeldDetail: true },
        { brokeCap: options.brokeCap ?? BROKE_BLOCK_CAP, includeHeldDetail: false },
        { brokeCap: 3, includeHeldDetail: false },
        { brokeCap: 0, includeHeldDetail: false },
        { brokeCap: 0, includeHeldDetail: false, maxAllRows: 100, maxNotChecked: 100 },
        { brokeCap: 0, includeHeldDetail: false, maxAllRows: 25, maxNotChecked: 25 },
        { brokeCap: 0, includeHeldDetail: false, maxAllRows: 0, maxNotChecked: 0 },
    ];
    for (const step of ladder) {
        const body = build(step);
        if (body.length <= PAYLOAD_BUDGET)
            return body;
    }
    // Last-resort trim, the equivalent of buildCheckOutput's:
    // drop whole trailing lines until the body fits. The header,
    // aggregate line and totals sit at the top, so the true totals
    // survive; the trim itself is stated in the body.
    const body = build(ladder[ladder.length - 1]);
    const trimNote = "…the remaining detail was trimmed to fit the comment size limit; the totals above are for the full run.";
    const lines = body.split("\n");
    const kept = [];
    let length = 0;
    for (const line of lines) {
        if (length + line.length + 1 + trimNote.length + 1 > PAYLOAD_BUDGET)
            break;
        kept.push(line);
        length += line.length + 1;
    }
    kept.push(trimNote);
    return kept.join("\n");
}
// Build the check run's output object: title (P8), a short summary
// and the detail text carrying the full per-function results —
// the M7 full record the comment points at. Each field is held to
// the same budget by the same ladder idea: detail rows are dropped
// from the end, in order, never the aggregate or the broke list's
// existence.
export function buildCheckOutput(result, options = {}) {
    const title = checkTitle(result);
    const summary = result.couldNotRun
        ? result.outcomeReason
        : `${aggregateLine(result)} ${DISCLAIMER}`;
    const lines = [aggregateLine(result), ""];
    for (const fn of result.checked) {
        lines.push(`${fn.name} · ${fn.file} · ${fn.summaryLine}`);
        for (const row of fn.rows) {
            lines.push(`- ${row.status === "held" ? "Held" : "Didn't hold"}: ${row.assumption} · ${row.input} → ${row.output}`);
        }
        lines.push("");
    }
    const notChecked = notCheckedSection(result);
    if (notChecked)
        lines.push(notChecked.replace(/^### /, ""), "");
    if (result.partial)
        lines.push("This check is partial: some changed functions were left unexamined, listed above.", "");
    lines.push(DISCLAIMER);
    let text = lines.join("\n");
    if (text.length > PAYLOAD_BUDGET) {
        // Drop whole trailing detail lines until the payload fits;
        // the aggregate line at the top always survives.
        const kept = [lines[0]];
        let length = lines[0].length;
        for (const line of lines.slice(1)) {
            if (length + line.length + 1 > PAYLOAD_BUDGET - 80)
                break;
            kept.push(line);
            length += line.length + 1;
        }
        kept.push("…the remaining detail was trimmed to fit the check output limit; the summary comment carries the totals.");
        text = kept.join("\n");
    }
    return { title, summary, text };
}
