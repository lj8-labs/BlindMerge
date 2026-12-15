// PR integration tests. Run with: npm test
//
// Covers the §5–§6 acceptance behaviour: what counts as a changed
// function (P3); the three check outcomes and their rules (P5–P7)
// — a broke assumption fails, nothing tested is never a pass, an
// error is never a failure of the code; the changed-function bound
// capping a partial check at no verdict (P9); the summary
// comment's required contents and reconciliation (M1–M8); exactly
// two permitted writes, with the one comment updated in place on a
// re-push (P11/P12); the v1 scope boundary (P2); and the language
// rule over everything the integration renders. GitHub is an
// injected fetch throughout — no network.

import { test } from "node:test";
import assert from "node:assert/strict";

import { findChangedFunctions, changedFilesBetween } from "../src/pr/changed.js";
import {
  checkChangedFunctions, couldNotRunResult, PR_LIMITS, NOT_CHECKED,
} from "../src/pr/check.js";
import {
  renderPrComment, buildCheckOutput, checkTitle, COMMENT_MARKER, PAYLOAD_BUDGET,
} from "../src/pr/comment.js";
import {
  postCheckRun, postOrUpdateSummaryComment, getPullRequest,
} from "../src/pr/github.js";
import { runPrCheck, postPrCheckResult } from "../src/pr/run.js";
import {
  prCheckWallScan, prCheckResultsRecord, wallUrlFor, wallRefForWall,
} from "../src/pr/wall.js";
import { scanIdFor } from "../src/hosted/hosted.js";
import { renderScanWall } from "../src/wall/scan-wall.js";

const FAST = { timeoutMs: 400 };

const BASE = [{
  path: "src/demo.js",
  source: "function keep(x) { return x; }\nmodule.exports = { keep };\n",
}];
const HEAD_FAIL = [{
  path: "src/demo.js",
  source: "function keep(x) { return x; }\n" +
    "function firstItem(list) { return list[0]; }\n" +
    "module.exports = { keep, firstItem };\n",
}];
const HEAD_PASS = [{
  path: "src/demo.js",
  source: "function keep(x) { return x; }\n" +
    "function firstItem(list) { if (!Array.isArray(list) || list.length === 0) return null; return list[0]; }\n" +
    "module.exports = { keep, firstItem };\n",
}];

async function checkPair(baseFiles, headFiles, options = {}) {
  const info = findChangedFunctions({
    baseFiles, headFiles,
    changedFiles: changedFilesBetween(baseFiles, headFiles),
  });
  const result = await checkChangedFunctions(
    { changed: info.changed, notChanged: info.notChanged, headFiles },
    { runner: FAST, ...options });
  return { info, result };
}

// ---------------------------------------------------------------------------
// Changed-function detection (P3)
// ---------------------------------------------------------------------------

test("an added function is changed; an untouched function in the same changed file is not", async () => {
  const { info, result } = await checkPair(BASE, HEAD_FAIL);
  assert.deepEqual(info.changed.map((f) => [f.name, f.change]), [["firstItem", "added"]]);
  assert.equal(result.reconciliation.ok, true);
  assert.equal(result.reconciliation.changed, 1);
});

test("a modified definition is changed, and a deleted function is listed as removed, never tested", async () => {
  const head = [{
    path: "src/demo.js",
    source: "function keep(x) { return x + 1; }\nmodule.exports = { keep };\n",
  }];
  const base = [{
    path: "src/demo.js",
    source: "function keep(x) { return x; }\nfunction gone(x) { return x * 2; }\n" +
      "module.exports = { keep, gone };\n",
  }];
  const { info, result } = await checkPair(base, head);
  assert.deepEqual(info.changed.map((f) => f.name), ["keep"]);
  assert.deepEqual(info.notChanged, [
    { name: "gone", file: "src/demo.js", reason: "removed in this PR" },
  ]);
  assert.ok(result.notChecked.some((e) => e.name === "gone" && e.kind === "removed"));
  assert.equal(result.reconciliation.ok, true);
});

test("a function moved to another file with an unchanged definition is listed as moved, not checked", async () => {
  const base = [
    { path: "src/a.js", source: "function mover(x) { return x * 3; }\nmodule.exports = { mover };\n" },
    { path: "src/b.js", source: "function other(x) { return x; }\nmodule.exports = { other };\n" },
  ];
  const head = [
    { path: "src/a.js", source: "module.exports = {};\n" },
    { path: "src/b.js", source: "function other(x) { return x; }\nfunction mover(x) { return x * 3; }\nmodule.exports = { other, mover };\n" },
  ];
  const { info } = await checkPair(base, head);
  assert.equal(info.changed.length, 0);
  assert.deepEqual(info.notChanged, [
    { name: "mover", file: "src/a.js", toFile: "src/b.js", reason: "moved: definition unchanged" },
  ]);
});

test("a docs-only change changes no functions", async () => {
  const base = [{ path: "README.md", source: "# a\n" }];
  const head = [{ path: "README.md", source: "# b\n" }];
  const info = findChangedFunctions({
    baseFiles: base, headFiles: head,
    changedFiles: changedFilesBetween(base, head),
  });
  assert.equal(info.changed.length, 0);
  assert.equal(info.notChanged.length, 0);
});

test("a change in a language no adapter is registered for changes no functions", async () => {
  // The changed-function finder picks each file's language
  // adapter by extension. No C adapter is registered yet,
  // so a .c change is out of scope, exactly as the direct
  // classification reported it before the routing; the same
  // source as .js is found, and a .ts change is found through
  // the TypeScript adapter. (This example used Python until
  // card 203 registered the Python adapter, then Java until
  // card 207 registered the Java adapter; a .java change is
  // now found through that adapter.)
  const source = "function add(a, b) { return a + b; }\n";
  const cBase = [{ path: "src/Add.c", source: "" }];
  const cHead = [{ path: "src/Add.c", source }];
  const cInfo = findChangedFunctions({
    baseFiles: cBase, headFiles: cHead,
    changedFiles: changedFilesBetween(cBase, cHead),
  });
  assert.equal(cInfo.changed.length, 0);
  assert.deepEqual(cInfo.filesConsidered, []);

  const tsBase = [{ path: "src/add.ts", source: "" }];
  const tsHead = [{ path: "src/add.ts", source: "function add(a: number, b: number): number { return a + b; }\n" }];
  const tsInfo = findChangedFunctions({
    baseFiles: tsBase, headFiles: tsHead,
    changedFiles: changedFilesBetween(tsBase, tsHead),
  });
  assert.equal(tsInfo.changed.length, 1);
  assert.equal(tsInfo.changed[0].name, "add");
  assert.deepEqual(tsInfo.filesConsidered, ["src/add.ts"]);

  const jsBase = [{ path: "src/add.js", source: "" }];
  const jsHead = [{ path: "src/add.js", source }];
  const jsInfo = findChangedFunctions({
    baseFiles: jsBase, headFiles: jsHead,
    changedFiles: changedFilesBetween(jsBase, jsHead),
  });
  assert.equal(jsInfo.changed.length, 1);
  assert.equal(jsInfo.changed[0].name, "add");
});

// ---------------------------------------------------------------------------
// The three outcomes (P5–P7) — the §6.1 demonstration set
// ---------------------------------------------------------------------------

test("FAIL: a changed function with a broke assumption fails the check, with the breaking input shown", async () => {
  const { result } = await checkPair(BASE, HEAD_FAIL);
  assert.equal(result.outcome, "failure");
  assert.equal(result.conclusion, "failure");
  assert.ok(result.totals.assumptionsBroke >= 1);
  const fn = result.checked.find((f) => f.name === "firstItem");
  assert.ok(fn.broke.length >= 1);
  assert.match(fn.broke[0].input, /firstItem\(null\)/);
  assert.match(fn.broke[0].output, /threw TypeError/);
  // M4: a guard suggestion is attached as text for the broke row.
  assert.ok(fn.broke.some((b) => typeof b.guard === "string" && b.guard.length > 0));
  assert.equal(result.reconciliation.ok, true);
});

test("PASS: changed functions whose assumptions all hold pass the check", async () => {
  const { result } = await checkPair(BASE, HEAD_PASS);
  assert.equal(result.outcome, "success");
  assert.equal(result.totals.assumptionsBroke, 0);
  assert.ok(result.totals.inputs > 0);
  assert.match(result.summaryLine, /^tested against \d+ inputs, \d+ assumptions held\.$/);
});

test("NO VERDICT: a PR with no changed functions is neutral, never a pass", async () => {
  const { result } = await checkPair(
    [{ path: "README.md", source: "# a\n" }], [{ path: "README.md", source: "# b\n" }]);
  assert.equal(result.outcome, "neutral");
  assert.equal(result.summaryLine, null);
  assert.match(result.outcomeReason, /nothing was tested/);
});

test("NO VERDICT: changed functions that are all ineligible are listed with reasons, never a pass", async () => {
  const head = [{
    path: "src/demo.js",
    source: "function keep(x) { return x; }\nfunction stamp() { return Date.now(); }\n" +
      "module.exports = { keep, stamp };\n",
  }];
  const { result } = await checkPair(BASE, head);
  assert.equal(result.outcome, "neutral");
  assert.equal(result.checked.length, 0);
  assert.ok(result.notChecked.some((e) => e.name === "stamp" && e.kind === "ineligible" && /wall clock/.test(e.reason)));
});

test("NO VERDICT: the bound caps a partial check — unexamined functions are listed and it cannot pass", async () => {
  const head = [{
    path: "src/demo.js",
    source: "function keep(x) { return x; }\n" +
      "function firstItem(list) { if (!Array.isArray(list) || list.length === 0) return null; return list[0]; }\n" +
      "function secondItem(list) { if (!Array.isArray(list) || list.length < 2) return null; return list[1]; }\n" +
      "module.exports = { keep, firstItem, secondItem };\n",
  }];
  const { result } = await checkPair(BASE, head, { maxFunctions: 1 });
  assert.equal(result.partial, true);
  assert.equal(result.outcome, "neutral");
  assert.ok(result.notChecked.some((e) => e.reason === NOT_CHECKED.bound));
  assert.equal(result.reconciliation.ok, true);
});

test("a changed function the harness cannot validly run is not checked, never a broke verdict", async () => {
  // The function uses Buffer, which the sandbox realm strips: every
  // row would record the realm's absence as the function's failure.
  // The scan's harness-validity rule applies here too, so the
  // function lands in the not-checked list with the reason.
  const head = [{
    path: "src/demo.js",
    source: "function keep(x) { return x; }\n" +
      "function isBuf(x) { return Buffer.isBuffer(x); }\n" +
      "module.exports = { keep, isBuf };\n",
  }];
  const { result } = await checkPair(BASE, head);
  assert.equal(result.checked.length, 0);
  const entry = result.notChecked.find((e) => e.name === "isBuf");
  assert.ok(entry);
  assert.equal(entry.kind, "error");
  assert.equal(entry.reason, NOT_CHECKED.error);
  assert.match(entry.detail, /Buffer/);
  assert.equal(result.reconciliation.ok, true);
});

test("a failure already found stands even when the run is also partial (P9)", async () => {
  const head = [{
    path: "src/demo.js",
    source: "function keep(x) { return x; }\n" +
      "function firstItem(list) { return list[0]; }\n" +
      "function secondItem(list) { if (!Array.isArray(list) || list.length < 2) return null; return list[1]; }\n" +
      "module.exports = { keep, firstItem, secondItem };\n",
  }];
  const { result } = await checkPair(BASE, head, { maxFunctions: 1 });
  assert.equal(result.partial, true);
  assert.equal(result.outcome, "failure");
});

test("a could-not-run result is neutral with the reason stated (P7)", () => {
  const result = couldNotRunResult("the tree read failed");
  assert.equal(result.outcome, "neutral");
  assert.match(result.outcomeReason, /Nothing in this PR was tested/);
  assert.equal(result.summaryLine, null);
});

test("the PR bound is 50 and a larger override is clamped to it (P9)", async () => {
  const { result } = await checkPair(BASE, HEAD_PASS, { maxFunctions: 500 });
  assert.equal(result.bounds.maxChangedFunctions, 50);
  assert.equal(PR_LIMITS.maxChangedFunctions, 50);
});

// ---------------------------------------------------------------------------
// The summary comment (M1–M8) and the check output (P8)
// ---------------------------------------------------------------------------

test("the comment carries the header, aggregate, per-function results, guards, not-checked list and full-results reference", async () => {
  const { result } = await checkPair(BASE, HEAD_FAIL);
  const body = renderPrComment(result, { headSha: "headsha1" });
  assert.ok(body.includes(COMMENT_MARKER));
  assert.ok(body.includes("## BlindMerge: PR check"));
  assert.ok(body.includes("`headsha1`"));
  assert.ok(body.includes("Check conclusion: failure"));
  // M2 aggregate, M3 table + broke detail.
  assert.match(body, /Tested against \d+ inputs across 1 changed function, \d+ of \d+ assumptions held, \d+ didn't hold\./);
  assert.ok(body.includes("| `firstItem` | `src/demo.js` |"));
  assert.ok(body.includes("firstItem(null)"));
  assert.ok(body.includes("Suggested guard:"));
  assert.ok(body.includes("All results: every function, every assumption"));
  // M7 full-results reference and the standing disclaimer.
  assert.ok(body.includes("Full results:"));
  assert.ok(body.includes("BlindMerge never edits code."));
  assert.ok(body.length <= PAYLOAD_BUDGET);
});

test("the comment for a partial check is labelled partial in its header (M6)", async () => {
  const head = [{
    path: "src/demo.js",
    source: "function keep(x) { return x; }\n" +
      "function firstItem(list) { if (!Array.isArray(list) || list.length === 0) return null; return list[0]; }\n" +
      "function secondItem(list) { if (!Array.isArray(list) || list.length < 2) return null; return list[1]; }\n" +
      "module.exports = { keep, firstItem, secondItem };\n",
  }];
  const { result } = await checkPair(BASE, head, { maxFunctions: 1 });
  const body = renderPrComment(result, { headSha: "h" });
  assert.ok(body.includes("## BlindMerge: PR check (partial)"));
  assert.ok(body.includes("### Partial check"));
  assert.ok(body.includes("### Not checked in this PR"));
});

test("check titles use the aggregate phrasing, or a plain no-verdict statement (P8)", async () => {
  const fail = (await checkPair(BASE, HEAD_FAIL)).result;
  // One phrasing of the broke count, not both: the summary line
  // already ends in "N broke" (the flow draft's §7.2 is either/or).
  assert.match(checkTitle(fail), /^BlindMerge: tested against \d+ inputs, \d+ of \d+ assumptions held, \d+ broke$/);
  assert.ok(!checkTitle(fail).includes("didn't hold"));
  const pass = (await checkPair(BASE, HEAD_PASS)).result;
  assert.match(checkTitle(pass), /^BlindMerge: tested against \d+ inputs, \d+ assumptions held$/);
  const none = (await checkPair(
    [{ path: "README.md", source: "# a\n" }], [{ path: "README.md", source: "# b\n" }])).result;
  assert.equal(checkTitle(none), "BlindMerge: no testable functions changed in this PR");
  const output = buildCheckOutput(fail, {});
  assert.ok(output.summary.length <= PAYLOAD_BUDGET);
  assert.ok(output.text.length <= PAYLOAD_BUDGET);
  assert.ok(output.text.includes("firstItem(null)"));
});

test("no rendered comment or check output upgrades a count into a claim", async () => {
  const banned = ["prov" + "en", "corr" + "ect", "verif" + "ied", "bug" + "-free",
    "guarante" + "ed", "100%", "saf" + "e"];
  const fail = (await checkPair(BASE, HEAD_FAIL)).result;
  const pass = (await checkPair(BASE, HEAD_PASS)).result;
  const none = couldNotRunResult("the tree read failed");
  for (const result of [fail, pass, none]) {
    const body = renderPrComment(result, { headSha: "h" });
    const output = buildCheckOutput(result, {});
    for (const text of [body, output.title, output.summary, output.text]) {
      for (const word of banned) {
        assert.ok(!new RegExp(`\\b${word}\\b`, "i").test(text),
          `rendered text contains banned wording: ${word}`);
      }
    }
  }
});

test("the comment budget holds at bound scale: 50 checked functions and a 600-entry not-checked list", () => {
  // Synthetic bound-scale result, in the shape check.js returns —
  // the probes Reviewer ran on the previous head (50 functions x
  // 10/15 broke inputs, and a 600-entry not-checked list) all
  // produced bodies over GitHub's 65,536-character refusal limit.
  const makeResult = (inputsPerFn, notCheckedCount) => {
    const checked = [];
    let totalBroke = 0;
    for (let f = 0; f < 50; f += 1) {
      const rows = [];
      const broke = [];
      for (let i = 0; i < inputsPerFn; i += 1) {
        const row = {
          caseId: `a${i}`, assumption: `returns a value for assumption number ${i} without throwing`,
          input: `fn${f}(${i}, "a fairly long input value designed to break things", [1, 2, 3])`,
          status: "broke", outcome: "threw", output: "threw TypeError: cannot read a property of undefined",
        };
        rows.push(row);
        broke.push({ assumptionId: row.caseId, assumption: row.assumption, input: row.input, output: row.output, outcome: row.outcome, guard: null });
        totalBroke += 1;
      }
      checked.push({
        name: `fn${f}`, file: `src/module-${f}.js`, line: f + 1,
        summary: { inputs: inputsPerFn, assumptionsTested: inputsPerFn, assumptionsHeld: 0, assumptionsBroke: inputsPerFn },
        summaryLine: `tested against ${inputsPerFn} inputs, 0 of ${inputsPerFn} assumptions held, ${inputsPerFn} broke.`,
        broke, rows,
      });
    }
    const notChecked = Array.from({ length: notCheckedCount }, (_, i) => ({
      name: `unchecked${i}`, file: `src/other-${i}.js`, line: i + 1,
      reason: "not checked: PR check bound reached", kind: "bound",
      detail: "a plain-language detail explaining why this particular function was not checked in this run",
    }));
    const totals = {
      inputs: 50 * inputsPerFn, assumptionsTested: 50 * inputsPerFn,
      assumptionsHeld: 0, assumptionsBroke: totalBroke,
    };
    return {
      outcome: "failure", conclusion: "failure", outcomeReason: null, partial: notCheckedCount > 0,
      totals,
      summaryLine: `tested against ${totals.inputs} inputs, 0 of ${totals.assumptionsTested} assumptions held, ${totalBroke} broke.`,
      checked, notChecked,
      reconciliation: { changed: 50 + notCheckedCount, checked: 50, notChecked: notCheckedCount, ok: true },
      bounds: { maxChangedFunctions: 50, batteryCap: 20 },
    };
  };
  for (const [inputsPerFn, notCheckedCount] of [[10, 0], [15, 0], [10, 600]]) {
    const result = makeResult(inputsPerFn, notCheckedCount);
    const body = renderPrComment(result, { headSha: "boundsha" });
    assert.ok(body.length <= PAYLOAD_BUDGET,
      `body of ${body.length} chars exceeds the ${PAYLOAD_BUDGET} budget (${inputsPerFn} inputs/fn, ${notCheckedCount} not-checked)`);
    // The true totals survive every trim.
    assert.ok(body.includes(`Tested against ${result.totals.inputs} inputs across 50 changed functions`));
    assert.ok(body.includes(`${result.totals.assumptionsBroke} didn't hold`));
    assert.ok(body.includes("## BlindMerge: PR check"));
    if (notCheckedCount > 0) {
      assert.ok(body.includes("### Not checked in this PR"));
      assert.ok(body.includes(`${notCheckedCount} entries were not checked in total`));
    }
  }
});

test("an extra note renders after the full-results line it is referred to", async () => {
  const { result } = await checkPair(BASE, HEAD_FAIL);
  const body = renderPrComment(result, {
    headSha: "h",
    wallRef: "the results are held with this run's record (see the note below)",
    extraNote: "the check run could not be posted for this head.",
  });
  const fullResultsAt = body.indexOf("Full results:");
  const noteAt = body.indexOf("Note: the check run could not be posted");
  assert.ok(fullResultsAt >= 0 && noteAt > fullResultsAt);
});

// ---------------------------------------------------------------------------
// The two permitted writes (P11/P12), via an injected fetch
// ---------------------------------------------------------------------------

function recordingFetch(handler) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? "GET", body: options.body ? JSON.parse(options.body) : null });
    return handler(url, options, calls);
  };
  impl.calls = calls;
  return impl;
}
const okJson = (data, status = 200) => ({ ok: true, status, json: async () => data });

test("a check run is one run: created in progress, then completed with the judged conclusion", async () => {
  const fetchImpl = recordingFetch(async (url, options) => {
    if (url.endsWith("/check-runs") && options.method === "POST") return okJson({ id: 77 }, 201);
    if (url.includes("/check-runs/77")) return okJson({ id: 77, html_url: "https://example/check/77" });
    throw new Error(`unexpected ${url}`);
  });
  const run = await postCheckRun({
    headSha: "abc", conclusion: "failure",
    output: { title: "t", summary: "s", text: "x" },
  }, { token: "t", fetchImpl, allowRepo: "lj8-labs/BlindMerge" });
  assert.equal(run.id, 77);
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[0].body.status, "in_progress");
  assert.equal(fetchImpl.calls[0].body.head_sha, "abc");
  assert.equal(fetchImpl.calls[1].body.status, "completed");
  assert.equal(fetchImpl.calls[1].body.conclusion, "failure");
});

test("a failed completing PATCH closes the created run as neutral, then still reports the failure", async () => {
  let patchAttempts = 0;
  const fetchImpl = recordingFetch(async (url, options) => {
    if (url.endsWith("/check-runs") && options.method === "POST") return okJson({ id: 78 }, 201);
    if (url.includes("/check-runs/78") && options.method === "PATCH") {
      patchAttempts += 1;
      if (patchAttempts === 1) return { ok: false, status: 500, json: async () => ({ message: "boom" }) };
      return okJson({ id: 78 });
    }
    throw new Error(`unexpected ${url}`);
  });
  await assert.rejects(
    () => postCheckRun({
      headSha: "abc", conclusion: "failure",
      output: { title: "t", summary: "s", text: "x" },
    }, { token: "t", fetchImpl, allowRepo: "lj8-labs/BlindMerge" }),
    /PATCH .* failed/);
  // Create + failed completion + one recovery PATCH, which closes
  // the run as completed/neutral rather than leaving it in progress.
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(fetchImpl.calls[2].body.status, "completed");
  assert.equal(fetchImpl.calls[2].body.conclusion, "neutral");
});

test("the summary comment is created once and updated in place on a re-push (P12)", async () => {
  const comments = [];
  const fetchImpl = recordingFetch(async (url, options) => {
    if (url.includes("/issues/9/comments") && (options.method ?? "GET") === "GET") return okJson(comments);
    if (url.endsWith("/issues/9/comments") && options.method === "POST") {
      const created = { id: 900, body: JSON.parse(options.body).body };
      comments.push(created);
      return okJson(created, 201);
    }
    if (url.includes("/issues/comments/900") && options.method === "PATCH") {
      comments[0].body = JSON.parse(options.body).body;
      return okJson({ id: 900 });
    }
    throw new Error(`unexpected ${url}`);
  });
  const options = { token: "t", fetchImpl, allowRepo: "lj8-labs/BlindMerge" };
  const body = `${COMMENT_MARKER}\n## BlindMerge: PR check`;
  const first = await postOrUpdateSummaryComment(9, body, options);
  const second = await postOrUpdateSummaryComment(9, `${body}\nupdated`, options);
  assert.equal(first.action, "created");
  assert.equal(second.action, "updated");
  assert.equal(second.id, 900);
  assert.equal(comments.length, 1);
  assert.ok(comments[0].body.includes("updated"));
  assert.equal(fetchImpl.calls.filter((c) => c.method === "POST").length, 1);
});

test("a repo outside the v1 scope is refused before any request (P2)", async () => {
  const fetchImpl = recordingFetch(async () => okJson({}));
  await assert.rejects(
    () => postCheckRun(
      { headSha: "a", conclusion: "neutral", output: { title: "t", summary: "s", text: "x" } },
      { token: "t", fetchImpl, repo: "someone/else" }),
    /outside the v1 scope/);
  assert.equal(fetchImpl.calls.length, 0);
});

// ---------------------------------------------------------------------------
// The installed-repo guard: the PR module acts on the
// repos of the caller's BlindMerge app installation
// ---------------------------------------------------------------------------

test("a repo in the caller's installation is acted on under the installed-repo guard", async () => {
  const fetchImpl = recordingFetch(async (url, options) => {
    if (url.endsWith("/check-runs") && options.method === "POST") return okJson({ id: 88 }, 201);
    if (url.includes("/check-runs/88")) return okJson({ id: 88, html_url: "https://example/check/88" });
    throw new Error(`unexpected ${url}`);
  });
  const run = await postCheckRun({
    headSha: "abc", conclusion: "success",
    output: { title: "t", summary: "s", text: "x" },
  }, { token: "t", fetchImpl, repo: "octo/widgets", installedRepos: ["octo/widgets", "octo/other"] });
  assert.equal(run.id, 88);
  assert.ok(fetchImpl.calls[0].url.includes("/repos/octo/widgets/check-runs"));
});

test("a repo outside the caller's installation is refused before any request", async () => {
  const fetchImpl = recordingFetch(async () => okJson({}));
  await assert.rejects(
    () => postCheckRun(
      { headSha: "a", conclusion: "neutral", output: { title: "t", summary: "s", text: "x" } },
      { token: "t", fetchImpl, repo: "someone/else", installedRepos: ["octo/widgets"] }),
    /not one of the repos BlindMerge is installed on/);
  assert.equal(fetchImpl.calls.length, 0);
  // The same refusal guards the reads: no request is made either.
  await assert.rejects(
    () => getPullRequest(3, { token: "t", fetchImpl, repo: "someone/else", installedRepos: ["octo/widgets"] }),
    /not one of the repos BlindMerge is installed on/);
  assert.equal(fetchImpl.calls.length, 0);
});

test("end to end on an installed repo: the guard admits the run's own repo", async () => {
  const baseSource = BASE[0].source;
  const headRef = { sha: "head-fail", source: HEAD_FAIL[0].source };
  const { fetchImpl, state } = fakeGitHub({ baseSource, headSourceRef: headRef });
  const run = await runPrCheck(10, {
    token: "t", fetchImpl, repo: "octo/widgets",
    installedRepos: ["octo/widgets"], checkOptions: { runner: FAST },
  });
  assert.equal(run.result.outcome, "failure");
  assert.equal(run.comment.action, "created");
  assert.equal(state.checkRuns.length, 1);
});

// ---------------------------------------------------------------------------
// The held wall and the comment's website link
// ---------------------------------------------------------------------------

test("the wall address is built from the site base, and is null without one", () => {
  assert.equal(
    wallUrlFor("https://blindmerge.example/", "octo/widgets", "abc123"),
    "https://blindmerge.example/scan?repo=octo%2Fwidgets&sha=abc123");
  assert.equal(wallUrlFor("", "octo/widgets", "abc123"), null);
  assert.equal(wallUrlFor(undefined, "octo/widgets", "abc123"), null);
  assert.match(wallRefForWall("https://blindmerge.example/scan?repo=x&sha=y"),
    /the full wall for this PR is on the BlindMerge website: https:\/\/blindmerge\.example\/scan/);
});

test("a PR check result converts to a wall the scan wall renders, guards on their rows", async () => {
  const { result } = await checkPair(BASE, HEAD_FAIL);
  const scan = prCheckWallScan(result, { repo: "octo/widgets", sha: "headsha9", filesWalked: 4 });
  assert.equal(scan.state, "complete");
  assert.equal(scan.repo, "octo/widgets");
  assert.equal(scan.sha, "headsha9");
  assert.equal(scan.label, "octo/widgets @ headsha9");
  assert.equal(scan.counts.scanned, 1);
  assert.equal(scan.counts.discovered, 1);
  assert.equal(scan.files.walked, 4);
  const fn = scan.scanned[0];
  assert.equal(fn.name, "firstItem");
  // The broke rows carry their suggested guards, where the wall
  // shows them; the held rows carry none.
  assert.ok(fn.rows.some((row) => typeof row.guard === "string" && row.guard.length > 0));
  assert.ok(fn.rows.filter((row) => row.status === "held").every((row) => !row.guard));
  const html = renderScanWall(scan, {});
  assert.ok(html.includes("firstItem"));
  assert.ok(html.includes("octo/widgets @ headsha9"));
});

test("the wall conversion maps the other outcomes onto the wall's own states", async () => {
  const none = (await checkPair(
    [{ path: "README.md", source: "# a\n" }], [{ path: "README.md", source: "# b\n" }])).result;
  const noneScan = prCheckWallScan(none, { repo: "octo/widgets", sha: "h" });
  assert.equal(noneScan.state, "no testable functions found");

  const couldNot = prCheckWallScan(couldNotRunResult("the tree read failed"),
    { repo: "octo/widgets", sha: "h" });
  assert.equal(couldNot.state, "failed");
  assert.match(couldNot.failure, /could not test this PR/);

  const head = [{
    path: "src/demo.js",
    source: "function keep(x) { return x; }\nfunction stamp() { return Date.now(); }\n" +
      "module.exports = { keep, stamp };\n",
  }];
  const ineligible = (await checkPair(BASE, head)).result;
  const scan = prCheckWallScan(ineligible, { repo: "octo/widgets", sha: "h" });
  assert.equal(scan.ineligible.length, 1);
  assert.equal(scan.ineligible[0].name, "stamp");
  assert.equal(scan.counts.ineligible, 1);
});

test("the held record for a PR check names its repo, head commit and PR, like a scan's", async () => {
  const { result } = await checkPair(BASE, HEAD_PASS);
  const record = prCheckResultsRecord(result,
    { repo: "octo/widgets", sha: "headsha9", prNumber: 12, filesWalked: 2 },
    "2026-12-06T00:00:00.000Z");
  assert.equal(record.repo, "octo/widgets");
  assert.equal(record.sha, "headsha9");
  assert.equal(record.scanId, scanIdFor("octo/widgets", "headsha9"));
  assert.equal(record.kind, "pr-check");
  assert.equal(record.prNumber, 12);
  assert.equal(record.scan.state, "complete");
  assert.equal(record.metrics.completed, true);
});

test("posting a recorded result links the comment's Full results line to the held wall", async () => {
  const { result } = await checkPair(BASE, HEAD_FAIL);
  const posted = { checkRun: null, bodies: [] };
  const api = {
    postCheckRun: async () => { posted.checkRun = { id: 5, htmlUrl: "https://example/check/5" }; return posted.checkRun; },
    postOrUpdateSummaryComment: async (n, body) => { posted.bodies.push(body); return { id: 6, action: "created" }; },
  };
  const wallUrl = "https://blindmerge.example/scan?repo=octo%2Fwidgets&sha=head-fail";
  const out = await postPrCheckResult(
    { number: 10, title: "Demo PR", headSha: "head-fail", baseSha: "base1", htmlUrl: "https://example/pr/10" },
    result,
    { repo: "octo/widgets", installedRepos: ["octo/widgets"], token: "t", api, wallUrl });
  assert.equal(out.checkError, null);
  assert.equal(out.comment.action, "created");
  const body = posted.bodies[0];
  const line = body.split("\n").find((l) => l.startsWith("Full results:"));
  assert.ok(line.includes(wallUrl), `Full results line carries no wall link: ${line}`);
  assert.ok(!body.includes("Checks tab"), "the Checks-tab wording is replaced when a wall is held");
});

test("posting a recorded result without a held wall keeps the current full-results wording", async () => {
  const { result } = await checkPair(BASE, HEAD_FAIL);
  const bodies = [];
  const api = {
    postCheckRun: async () => ({ id: 5, htmlUrl: "https://example/check/5" }),
    postOrUpdateSummaryComment: async (n, body) => { bodies.push(body); return { id: 6, action: "created" }; },
  };
  await postPrCheckResult(
    { number: 10, title: "Demo PR", headSha: "head-fail", baseSha: "base1", htmlUrl: "https://example/pr/10" },
    result,
    { repo: "octo/widgets", installedRepos: ["octo/widgets"], token: "t", api });
  assert.ok(bodies[0].includes(
    "Full results: the full per-input results are in the BlindMerge check run's detail on this PR's Checks tab."));
});

test("a wall link survives a failed check-run post, and the note says where the record lives", async () => {
  const { result } = await checkPair(BASE, HEAD_FAIL);
  const bodies = [];
  const api = {
    postCheckRun: async () => { throw new Error("the app token was refused"); },
    postOrUpdateSummaryComment: async (n, body) => { bodies.push(body); return { id: 6, action: "created" }; },
  };
  const wallUrl = "https://blindmerge.example/scan?repo=octo%2Fwidgets&sha=head-fail";
  const out = await postPrCheckResult(
    { number: 10, title: "Demo PR", headSha: "head-fail", baseSha: "base1", htmlUrl: "https://example/pr/10" },
    result,
    { repo: "octo/widgets", installedRepos: ["octo/widgets"], token: "t", api, wallUrl });
  assert.match(out.checkError, /refused/);
  assert.ok(bodies[0].includes(wallUrl));
  assert.ok(bodies[0].includes("The wall linked above is this run's record"));
});

// ---------------------------------------------------------------------------
// End to end over a fake GitHub: three outcomes + a re-push (§6.1)
// ---------------------------------------------------------------------------

function fakeGitHub({ baseSource, headSourceRef }) {
  const state = { comments: [], checkRuns: [], nextCheck: 500 };
  const b64 = (text) => Buffer.from(text).toString("base64");
  const fetchImpl = async (url, options = {}) => {
    const method = options.method ?? "GET";
    const body = options.body ? JSON.parse(options.body) : null;
    if (url.endsWith("/pulls/10") && method === "GET") {
      return okJson({
        number: 10, title: "Demo PR", state: "open", html_url: "https://example/pr/10",
        head: { sha: headSourceRef.sha, ref: "demo" }, base: { sha: "base1", ref: "main" },
      });
    }
    if (url.includes("/pulls/10/files")) {
      return okJson([{ filename: "src/demo.js", status: "modified" }]);
    }
    if (url.includes("/git/trees/base1")) {
      return okJson({ truncated: false, tree: [{ type: "blob", path: "src/demo.js", sha: "blob-base" }] });
    }
    if (url.includes("/git/trees/")) {
      return okJson({ truncated: false, tree: [{ type: "blob", path: "src/demo.js", sha: "blob-head" }] });
    }
    if (url.endsWith("/git/blobs/blob-base")) return okJson({ encoding: "base64", content: b64(baseSource) });
    if (url.endsWith("/git/blobs/blob-head")) return okJson({ encoding: "base64", content: b64(headSourceRef.source) });
    if (url.endsWith("/check-runs") && method === "POST") {
      const run = { id: state.nextCheck, ...body };
      state.nextCheck += 1;
      state.checkRuns.push(run);
      return okJson({ id: run.id }, 201);
    }
    if (url.includes("/check-runs/") && method === "PATCH") {
      const id = Number(url.split("/check-runs/")[1]);
      Object.assign(state.checkRuns.find((r) => r.id === id), body);
      return okJson({ id });
    }
    if (url.includes("/issues/10/comments") && method === "GET") return okJson(state.comments);
    if (url.endsWith("/issues/10/comments") && method === "POST") {
      const created = { id: 900, body: body.body };
      state.comments.push(created);
      return okJson(created, 201);
    }
    if (url.includes("/issues/comments/900") && method === "PATCH") {
      state.comments[0].body = body.body;
      return okJson({ id: 900 });
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  return { fetchImpl, state };
}

test("end to end: FAIL, PASS and NO VERDICT runs post one check and one comment each; a re-push updates the comment", async () => {
  const baseSource = BASE[0].source;
  const headRef = { sha: "head-fail", source: HEAD_FAIL[0].source };
  const { fetchImpl, state } = fakeGitHub({ baseSource, headSourceRef: headRef });
  const options = { token: "t", fetchImpl, allowRepo: "lj8-labs/BlindMerge", signature: "BlindMerge (local run)",
    checkOptions: { runner: FAST } };

  const failRun = await runPrCheck(10, options);
  assert.equal(failRun.result.outcome, "failure");
  assert.equal(failRun.checkError, null);
  assert.equal(failRun.comment.action, "created");
  assert.equal(state.checkRuns.length, 1);
  assert.equal(state.checkRuns[0].conclusion, "failure");
  assert.equal(state.comments.length, 1);
  assert.ok(state.comments[0].body.includes("`head-fail`"));
  assert.ok(state.comments[0].body.includes("\n\nBlindMerge (local run)"));

  // Re-push: a new head SHA gets its own check run, and the same
  // comment is edited to describe it — never a second comment.
  headRef.sha = "head-pass";
  headRef.source = HEAD_PASS[0].source;
  const passRun = await runPrCheck(10, options);
  assert.equal(passRun.result.outcome, "success");
  assert.equal(passRun.comment.action, "updated");
  assert.equal(state.comments.length, 1);
  assert.ok(state.comments[0].body.includes("`head-pass`"));
  assert.equal(state.checkRuns.length, 2);
  assert.equal(state.checkRuns[1].head_sha, "head-pass");
  assert.equal(state.checkRuns[1].conclusion, "success");

  // No testable change: the head is the base again.
  headRef.sha = "head-none";
  headRef.source = baseSource;
  const noneRun = await runPrCheck(10, options);
  assert.equal(noneRun.result.outcome, "neutral");
  assert.equal(state.checkRuns[2].conclusion, "neutral");
  assert.equal(state.comments.length, 1);
  assert.ok(state.comments[0].body.includes("nothing was tested"));
});
