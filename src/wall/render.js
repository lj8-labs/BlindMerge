// Proof-wall rendering — shared by the wall page and the runner tests.
//
// This module has no Node and no DOM dependency: it turns runner results
// into HTML text, so the same rendering is exercised in tests and shown
// in the browser. The wall page streams rows in one at a time; this
// module owns what each row and the summary say.
//
// The summary is the one permitted form of words, built in exactly one
// place: summaryLine below. Nothing else in the wall upgrades a count
// into a claim.
export function escapeHtml(text) {
    return String(text)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}
// The permitted summary phrasing, and the only summary the wall makes.
export function summaryLine(summary) {
    return `tested against ${summary.inputs} inputs, ${summary.assumptionsHeld} assumptions held.`;
}
export function summaryLineForResults(results) {
    const totals = { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0 };
    for (const result of results) {
        if (result.rejected)
            continue;
        totals.inputs += result.summary.inputs;
        totals.assumptionsTested += result.summary.assumptionsTested;
        totals.assumptionsHeld += result.summary.assumptionsHeld;
    }
    return summaryLine(totals);
}
const STATUS_LABEL = {
    held: "Held",
    broke: "Didn't hold",
    rejected: "Couldn't be tested",
};
export function renderRow(row) {
    const status = row.status === "held" ? "held" : row.status === "rejected" ? "rejected" : "broke";
    const label = STATUS_LABEL[row.status] ?? STATUS_LABEL.broke;
    // Blackout tile anatomy: input and outcome first, the assumption
    // sentence only on a tile that did not hold (or could not be
    // tested), then the status line with its dot. Held tiles stay
    // compact, as designed. The assumption carries its label so the
    // tile states plainly what was tested: the sentence is the
    // assumption, the status line below is what happened to it.
    const assumption = row.assumption && status !== "held"
        ? `<p class="assume"><span class="assume-label">Assumption:</span> ${escapeHtml(row.assumption)}</p>`
        : "";
    const input = row.input
        ? `<div class="io">${escapeHtml(row.input)} <span class="arr">&rarr;</span></div>`
        : "";
    return (`<article class="tile ${status}">` +
        input +
        `<div class="out">${escapeHtml(row.output ?? "")}</div>` +
        assumption +
        `<div class="st"><span class="dot"></span>${escapeHtml(label)}</div>` +
        `</article>`);
}
export function renderFunctionResult(result) {
    const heading = result.functionName
        ? `<h3>${escapeHtml(result.functionName)}</h3>`
        : "<h3>Submitted function</h3>";
    if (result.rejected) {
        return (`<section class="function-result rejected">` +
            heading +
            `<p class="rejection">Couldn't be tested: ${escapeHtml(result.rejectionReason)}</p>` +
            `</section>`);
    }
    const rows = result.rows.map(renderRow).join("");
    return (`<section class="function-result">` +
        heading +
        `<p class="summary">BlindMerge: ${escapeHtml(summaryLine(result.summary))}</p>` +
        `<div class="wall">${rows}</div>` +
        `</section>`);
}
// Full wall: one or more function results, with the combined summary on
// top in the permitted phrasing only.
export function renderWall(results) {
    const list = Array.isArray(results) ? results : [results];
    const tested = list.filter((result) => !result.rejected);
    const header = tested.length
        ? `<p class="summary" role="status">BlindMerge: ${escapeHtml(summaryLineForResults(list))}</p>`
        : `<p class="summary" role="status">Nothing was tested in this run.</p>`;
    return header + list.map(renderFunctionResult).join("");
}
