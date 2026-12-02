// End-to-end PR check run (card 53): read a PR on the connected
// demonstration repo, check its changed pure functions, and post
// the two permitted writes — one check run for the head SHA and
// the one summary comment, updated in place (P11/P12).
//
// The flow:
//   1. Read the PR, its changed-file list, and the JavaScript
//      trees at its base and head SHAs (GETs only).
//   2. Find the changed functions (P3) and check them (§5.2).
//   3. Create and complete the check run with the judged
//      conclusion and the full-results output text.
//   4. Render the summary comment for the head SHA and create it,
//      or update the existing one in place.
//
// Failure behaviour (P7/C8): if the reads or the engine fail before
// a result exists, the run still completes its check as NO VERDICT
// with the reason stated, and the comment says the same — an error
// in the tooling is never a pass and never a failure of the code.
// If creating the check itself is refused (for example the app
// token does not hold the checks permission), that failure is
// reported to the caller as `checkError` and the comment is still
// attempted, so the PR carries the result in at least one place;
// the caller (the tool) surfaces both facts plainly.
//
// The comment body posted by this module's caller in the team's
// own demonstration is signed by the caller (see
// tools/run-pr-check.js); the rendered product body itself is kept
// free of team bookkeeping.

import { findChangedFunctions } from "./changed.js";
import { checkChangedFunctions, couldNotRunResult } from "./check.js";
import { renderPrComment, buildCheckOutput } from "./comment.js";
import {
  getPullRequest, listPullRequestFiles, readJsTreeAtSha,
  postCheckRun, postOrUpdateSummaryComment,
} from "./github.js";

export async function runPrCheck(prNumber, options = {}) {
  const github = {
    getPullRequest: options.api?.getPullRequest ?? getPullRequest,
    listPullRequestFiles: options.api?.listPullRequestFiles ?? listPullRequestFiles,
    readJsTreeAtSha: options.api?.readJsTreeAtSha ?? readJsTreeAtSha,
    postCheckRun: options.api?.postCheckRun ?? postCheckRun,
    postOrUpdateSummaryComment:
      options.api?.postOrUpdateSummaryComment ?? postOrUpdateSummaryComment,
  };
  const apiOptions = {
    repo: options.repo, allowRepo: options.allowRepo,
    token: options.token, fetchImpl: options.fetchImpl,
  };

  const pr = await github.getPullRequest(prNumber, apiOptions);

  let result;
  let changedInfo = null;
  try {
    const [changedFiles, baseFiles, headFiles] = await Promise.all([
      github.listPullRequestFiles(prNumber, apiOptions),
      github.readJsTreeAtSha(pr.baseSha, apiOptions),
      github.readJsTreeAtSha(pr.headSha, apiOptions),
    ]);
    changedInfo = findChangedFunctions({ baseFiles, headFiles, changedFiles });
    result = await checkChangedFunctions(
      { changed: changedInfo.changed, notChanged: changedInfo.notChanged, headFiles },
      options.checkOptions ?? {});
  } catch (err) {
    result = couldNotRunResult(err && err.message ? err.message : String(err));
  }

  const output = buildCheckOutput(result, { headSha: pr.headSha });
  let checkRun = null;
  let checkError = null;
  try {
    checkRun = await github.postCheckRun({
      headSha: pr.headSha,
      conclusion: result.conclusion,
      output,
      detailsUrl: pr.htmlUrl,
    }, apiOptions);
  } catch (err) {
    checkError = err && err.message ? err.message : String(err);
  }

  const body = renderPrComment(result, {
    headSha: pr.headSha,
    wallRef: checkRun
      ? "the full per-input results are in the BlindMerge check run's detail on this PR's Checks tab"
      : "the full per-input results are held with this run's record (the check run could not be posted — see the note below)",
    // The note the wallRef above points at: without it the
    // reference dangles, and the full-results statement has to
    // say where the results actually are in this path — in this
    // comment's own All results section, when one was produced.
    extraNote: checkRun
      ? null
      : "the BlindMerge check run could not be posted for this head, so there is no check-run detail " +
        "on the Checks tab for this run. " +
        (result.checked.length > 0
          ? "The full per-input results for this run are in the All results section above."
          : "No per-input results were produced in this run."),
  });
  const signedBody = options.signature ? `${body}\n\n— ${options.signature}` : body;
  let comment = null;
  let commentError = null;
  try {
    comment = await github.postOrUpdateSummaryComment(prNumber, signedBody, apiOptions);
  } catch (err) {
    commentError = err && err.message ? err.message : String(err);
  }

  return {
    pr: { number: pr.number, title: pr.title, headSha: pr.headSha, baseSha: pr.baseSha, htmlUrl: pr.htmlUrl },
    changed: changedInfo
      ? { changed: changedInfo.changed.length, notChanged: changedInfo.notChanged.length }
      : null,
    result,
    checkRun,
    checkError,
    comment,
    commentError,
  };
}
