// Copy for the repo-scan results wall (card 52).
//
// Every user-facing string the scan wall renders lives in this one
// module, so a wording pass touches one file. The strings are the
// [COPY] / [PATTERN] strings from Design & Growth's repo-scan flow
// draft (card 47, ~/workspace/blindmerge/design/repo-scan-flow-and-copy.md
// §§5–6 and §8), with the bracketed values substituted at runtime.
//
// Language rule (acceptance criteria §1.4): the wall reports counts
// and nothing else. The only summary claim is the count sentence —
// "tested against N inputs, X assumptions held", extended (never
// replaced) when some assumptions did not hold. No string here
// upgrades a count into a guarantee, and the two verdict words the
// rule bans appear nowhere in this file.
//
// Two fields the design's tile anatomy names are not in the scan
// result the engine produces (card 50): a per-tile "why it matters"
// sentence and a suggested guard. The renderer shows both when a
// tile carries them and omits them when it does not — nothing here
// invents either one. The next-step line below is therefore only
// rendered for a wall in which at least one tile carries a guard.

export function plural(n, one, many) {
  return n === 1 ? one : many;
}

// §5.1 item 4 — the standing disclaimer, always the last line of
// the summary block.
export const DISCLAIMER =
  "A held assumption means it survived every input in this run. " +
  "It is not a guarantee about inputs that weren't run.";

// §5.2 — the next-step line for a wall with failures, rendered only
// when at least one red tile carries a suggested guard (see the
// note at the top of this file).
export const NEXT_STEP_WITH_GUARDS =
  "Start with the red tiles. Most fixes are one guard line — each red tile " +
  "suggests one, and nothing is applied to your code unless you add it yourself.";

// §6.4 — the follow-up line under a tile's suggested guard.
export const GUARD_LABEL = "Suggested guard:";
export const GUARD_FOLLOW_UP =
  "Add it yourself, then scan again — this tile only turns green when a " +
  "re-run shows the assumption holding.";

// §5.5 — partial scan strings.
export const PARTIAL_BANNER = "Partial scan";
export const PARTIAL_RESCAN_HINT = "A new scan starts from the beginning.";

// §6.5 — the not-yet-tested row, and the two "couldn't be tested"
// rows for functions the scan attempted but could not finish.
export const NOT_YET_TESTED = "Not yet tested in this scan.";
export const COULDNT_BE_TESTED_ERRORED =
  "Couldn't be tested: it errored before testing finished.";
export const COULDNT_BE_TESTED_TIMED_OUT =
  "Couldn't be tested: it timed out in the sandbox.";

// §6.5 — the only skip reasons the wall shows in v1. The engine's
// own reason strings are mapped onto exactly these by
// skipReasonFor in scan-wall.js.
export const SKIP_REASONS = Object.freeze({
  io: "Skipped: reads or writes files, the network or a database.",
  dom: "Skipped: touches the DOM or renders UI.",
  nondeterministic:
    "Skipped: uses randomness or the current time, so its results change between runs.",
  state:
    "Skipped: changes state outside itself, so it can't be tested on inputs alone.",
  notJavaScript: "Skipped: not JavaScript — BlindMerge tests JavaScript only, for now.",
  unsupported:
    "Skipped: BlindMerge couldn't lift this function out to test it on its own yet.",
});

// §6.6 — filter chips and the empty-search line.
export const FILTERS = Object.freeze([
  { id: "all", label: "All" },
  { id: "broke", label: "Didn't hold" },
  { id: "held", label: "Held" },
  { id: "skipped", label: "Skipped" },
  { id: "not-tested", label: "Not yet tested" },
]);

export function noMatchesLine(query) {
  return `No functions match "${query}" in this scan.`;
}

export const NO_FUNCTIONS_IN_GROUP = "No functions in this group in this scan.";

// §6.8 — shown under the summary block whenever a filter or a
// search narrows the wall: the summary still covers the whole scan.
export function showingLine(shown, total) {
  return `Showing ${shown} of ${total} functions. The summary above covers the whole scan.`;
}

// §6.3 — the sort toggle.
export const SORT_LABELS = Object.freeze({
  failures: "Failures first",
  file: "File order",
});

// ---------------------------------------------------------------------------
// Pattern strings — the bracketed values substituted at runtime.
// ---------------------------------------------------------------------------

// §5.1 item 2 / §5.2 / §5.5 — the repo summary sentence. The
// permitted phrasing (§1.4) with the count of functions folded in:
// extended with "of Y … Z broke" when some assumptions did not
// hold, and with "D of T functions" when the scan is partial.
export function summarySentence(scan) {
  const { inputs, assumptionsTested, assumptionsHeld, assumptionsBroke } = scan.totals;
  const tested = scan.counts.scanned;
  const eligible = scan.counts.eligible;
  const across = scan.partial
    ? `${tested} of ${eligible} ${plural(eligible, "function", "functions")}`
    : `${tested} ${plural(tested, "function", "functions")}`;
  if (assumptionsBroke > 0) {
    return (
      `BlindMerge — tested against ${inputs} inputs across ${across}, ` +
      `${assumptionsHeld} of ${assumptionsTested} assumptions held, ${assumptionsBroke} broke.`
    );
  }
  return (
    `BlindMerge — tested against ${inputs} inputs across ${across}, ` +
    `${assumptionsHeld} assumptions held.`
  );
}

// §5.1 item 3 — the count line.
export function countLine(scan) {
  const { scanned, ineligible, notScanned } = scan.counts;
  return (
    `${scanned} ${plural(scanned, "function", "functions")} tested · ` +
    `${ineligible} skipped · ${notScanned} not yet tested`
  );
}

// §4.3 (S4) — the file accounting, one compact line: files walked,
// files skipped with their categories, files the walk bound left.
export function filesLine(scan) {
  const { walked, skipped, notWalked } = scan.files;
  const categories = Object.entries(scan.files.skippedByCategory)
    .map(([category, n]) => `${category}: ${n}`)
    .join(", ");
  let line =
    `Files walked: ${walked} · Files skipped: ${skipped.length}` +
    (categories ? ` (${categories})` : "") +
    ` · Files not walked: ${notWalked}`;
  if (scan.counts.anonymousCallbacks > 0) {
    line += ` · Anonymous callbacks counted: ${scan.counts.anonymousCallbacks}`;
  }
  return line;
}

// §5.2 — the lead line for a wall where at least one assumption
// did not hold.
export function failuresLead(scan) {
  const broke = scan.totals.assumptionsBroke;
  const brokeFunctions = scan.scanned.filter(
    (fn) => fn.summary.assumptionsBroke > 0,
  ).length;
  return (
    `${broke} ${plural(broke, "assumption", "assumptions")} didn't hold, in ` +
    `${brokeFunctions} ${plural(brokeFunctions, "function", "functions")}. ` +
    "Each red tile shows the exact input that broke it and what the function did."
  );
}

// §5.4 — the lead and follow-on lines for a wall where everything
// held. The follow-on is mandatory in this state: it is where
// over-trust happens.
//
// The follow-on's final sentence — "Add your own inputs on any
// function to push it harder." — was held back when the wall first
// shipped (PR #9), because it invites the §6.7 per-function
// actions and those did not exist yet; shipping the invitation
// first would have promised functionality that was not there. The
// §6.7 actions have now landed (card 56, src/wall/actions.js), so
// the sentence is restored and the invitation is true. The
// mandatory caution — the part §5.4 exists for — is unchanged.
export function allHeldLead(scan) {
  const tested = scan.counts.scanned;
  return (
    `Every assumption in this run held. ${tested} ` +
    `${plural(tested, "function was", "functions were")} tested against ` +
    `${scan.totals.inputs} inputs, including empty, null, negative, very large ` +
    "and out-of-order inputs where those applied."
  );
}

export function allHeldFollowOn(scan) {
  return (
    "That means these functions survived this battery. It doesn't mean they " +
    `handle every possible input — only the ${scan.totals.inputs} that were run. ` +
    "Add your own inputs on any function to push it harder."
  );
}

// §6.7 — the per-function actions. The three labels are the
// design's [COPY] strings, rendered on every scanned function by
// scan-wall.js and wired to the engine by actions.js. The rest is
// the smallest honest wording for the input field the first
// action opens and for an input the wall cannot read: nothing
// here claims a result that was not run.
export const ACTION_ADD_INPUT = "Add your own input";
export const ACTION_RETEST = "Re-test this function";
export const ACTION_COPY_RESULT = "Copy result";
export const OWN_INPUT_RUN = "Run this input";
export const OWN_INPUT_PLACEHOLDER = "Arguments as a JSON list — e.g. [null, 10]";
export const OWN_INPUT_UNREADABLE =
  "That input couldn't be read as a JSON list of arguments. Nothing was run.";

// §5.5 — the explanation under a partial scan's summary sentence.
export function partialExplanation(scan) {
  const { scanned, notScanned } = scan.counts;
  return (
    `Only the ${scanned} tested ${plural(scanned, "function has", "functions have")} ` +
    `results. The other ${notScanned} are listed as not yet tested — this scan ` +
    "says nothing about them."
  );
}

// §5.3 — the no-testable-functions state.
export function noTestableHeading(scan) {
  return `No testable functions found in ${scan.repo ?? scan.label}`;
}

export const NO_TESTABLE_BODY =
  "BlindMerge tests JavaScript pure functions — functions that take inputs and " +
  "return a result, without touching the DOM, the network, files, randomness " +
  "or the clock. This scan didn't find any that fit. That usually means one " +
  "of these:";

export const NO_TESTABLE_REASONS = Object.freeze([
  "The code is in another language — BlindMerge tests JavaScript only, for now.",
  "The functions mostly do I/O, render UI, or call services, rather than transforming inputs into a result.",
  "The logic lives inside classes, callbacks or framework hooks in a shape BlindMerge can't lift out and test yet.",
]);

export function noTestableSeenLine(scan) {
  return (
    `The scan walked ${scan.files.walked} files and found ` +
    `${scan.counts.discovered} ${plural(scan.counts.discovered, "function", "functions")}, ` +
    "all skipped. Every skipped function and its reason is listed below — " +
    "check the list if you expected something to be tested."
  );
}

// §6.1 / §9 — a scanned function's own row line, in the design's
// format: "calculateTotal — tested against 15 inputs, 12
// assumptions held · 3 didn't hold".
export function functionLine(fn) {
  const { inputs, assumptionsHeld, assumptionsBroke } = fn.summary;
  let line =
    `tested against ${inputs} inputs, ${assumptionsHeld} ` +
    `${plural(assumptionsHeld, "assumption", "assumptions")} held`;
  if (assumptionsBroke > 0) line += ` · ${assumptionsBroke} didn't hold`;
  return line;
}

// §6.8 — the polite live announcement as each function finishes
// during a live render: per function, never per tile.
export function functionFinishedLine(fn) {
  const { assumptionsHeld, assumptionsBroke } = fn.summary;
  let line =
    `${fn.name} finished: ${assumptionsHeld} ` +
    `${plural(assumptionsHeld, "assumption", "assumptions")} held`;
  if (assumptionsBroke > 0) line += `, ${assumptionsBroke} didn't hold`;
  return line;
}
