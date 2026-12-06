#!/usr/bin/env node
// Run the BlindMerge PR check end-to-end on a PR of the
// demonstration repo (lj8-labs/BlindMerge) and post its two
// permitted writes: one check run for the PR's head SHA and the
// one summary comment, updated in place on re-runs.
//
//   BLINDMERGE_GITHUB_TOKEN=<GitHub App token> \
//     node tools/run-pr-check.js <pr-number> [--dry-run]
//
// --dry-run reads the PR and runs the check, then prints the
// outcome and the comment it would post, without any write.
//
// The posted comment is signed "BlindMerge (local run)", so a
// comment posted by this local tool is never mistaken for one
// posted by the hosted app. Exits 1 when
// either permitted write failed, so a caller never mistakes a
// half-posted run for a completed one.

import { runPrCheck } from "../src/pr/run.js";
import { renderPrComment } from "../src/pr/comment.js";
import { getPullRequest, listPullRequestFiles, readJsTreeAtSha } from "../src/pr/github.js";
import { findChangedFunctions } from "../src/pr/changed.js";
import { checkChangedFunctions, couldNotRunResult } from "../src/pr/check.js";

const args = process.argv.slice(2);
const prNumber = Number(args.find((a) => /^\d+$/.test(a)));
const dryRun = args.includes("--dry-run");
if (!prNumber) {
  console.error("usage: node tools/run-pr-check.js <pr-number> [--dry-run]");
  process.exit(2);
}

if (dryRun) {
  const options = {};
  const pr = await getPullRequest(prNumber, options);
  let result;
  try {
    const [changedFiles, baseFiles, headFiles] = await Promise.all([
      listPullRequestFiles(prNumber, options),
      readJsTreeAtSha(pr.baseSha, options),
      readJsTreeAtSha(pr.headSha, options),
    ]);
    const info = findChangedFunctions({ baseFiles, headFiles, changedFiles });
    result = await checkChangedFunctions(
      { changed: info.changed, notChanged: info.notChanged, headFiles }, {});
    console.log(`Changed functions: ${info.changed.length}, not changed: ${info.notChanged.length}`);
  } catch (err) {
    result = couldNotRunResult(err && err.message ? err.message : String(err));
  }
  console.log(`PR #${pr.number} @ ${pr.headSha}`);
  console.log(`Outcome: ${result.outcome}${result.outcomeReason ? ` — ${result.outcomeReason}` : ""}`);
  if (result.summaryLine) console.log(`Summary: ${result.summaryLine}`);
  console.log("--- comment that would be posted ---");
  console.log(renderPrComment(result, { headSha: pr.headSha }));
  process.exit(0);
}

const run = await runPrCheck(prNumber, { signature: "BlindMerge (local run)" });
console.log(`PR #${run.pr.number} @ ${run.pr.headSha}`);
console.log(`Outcome: ${run.result.outcome}${run.result.outcomeReason ? ` — ${run.result.outcomeReason}` : ""}`);
if (run.result.summaryLine) console.log(`Summary: ${run.result.summaryLine}`);
console.log(`Checked: ${run.result.checked.length}, not checked: ${run.result.notChecked.length}`);
if (run.checkRun) console.log(`Check run: #${run.checkRun.id} (${run.result.conclusion})`);
if (run.checkError) console.log(`Check run FAILED to post: ${run.checkError}`);
if (run.comment) console.log(`Summary comment: #${run.comment.id} (${run.comment.action})`);
if (run.commentError) console.log(`Summary comment FAILED to post: ${run.commentError}`);
process.exit(run.checkError || run.commentError ? 1 : 0);
