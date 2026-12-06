#!/usr/bin/env node
// Post one hosted PR check's result (card 114, PR 2). Runs in
// the scan workflow's report job, the one job in the PR check
// path that holds the app identity after the check has run.
//
//   BLINDMERGE_APP_PRIVATE_KEY=<app private key> \
//     node tools/report-pr-check.js --record <file> \
//       --installation <installation id> [--site-url <url>]
//
// <file> is the report record the execute job produced
// (tools/run-hosted-pr-check.js): the PR's identity and the
// full check result. This tool:
//   1. mints a short-lived token for the named installation and
//      reads its repository list back from GitHub; a repo that
//      is not in it is refused in plain language before anything
//      is posted (the installed-repo check, run again here
//      because this is the job that writes);
//   2. looks for the run's held wall in the service repo's
//      artefact store (read under the service installation, as
//      every wall read is); when a wall is held and a site
//      address was passed, the summary comment's Full results
//      line links to that wall on the website; when no wall is
//      held, the comment keeps its existing wording;
//   3. posts the two permitted writes under the BlindMerge app
//      identity (blindmerge[bot]): one check run for the head
//      commit and the one summary comment, updated in place.
// The comment carries no signature: this is the product
// speaking on a user's repo, not the team speaking on its own.
// Exits 1 when either write failed, so a caller never mistakes
// a half-posted run for a completed one. The tokens minted here
// live only in this process's memory and are never printed.

import { readFileSync } from "node:fs";
import { listInstallationRepos, notInstalledReason } from "../src/hosted/installation.js";
import { readHeldScan } from "../src/hosted/hosted.js";
import { postPrCheckResult } from "../src/pr/run.js";
import { wallUrlFor } from "../src/pr/wall.js";

const args = process.argv.slice(2);
const option = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};
const recordFile = option("--record");
const installation = option("--installation");
const siteUrl = option("--site-url") ?? "";
if (!recordFile || !installation) {
  console.error("usage: node tools/report-pr-check.js --record <file> --installation <id> [--site-url <url>]");
  process.exit(2);
}

function fail(reason) {
  console.error(`Refused: ${reason}`);
  process.exit(1);
}

const record = JSON.parse(readFileSync(recordFile, "utf8"));

// The installed-repo check, at the job that writes.
const listed = await listInstallationRepos(installation);
if (!listed.ok) fail(listed.reason);
if (!listed.repos.some((entry) => entry.fullName === record.repo)) {
  fail(notInstalledReason(record.repo));
}
const token = listed.token;
const installedRepos = listed.repos.map((entry) => entry.fullName);

// The held wall decides the comment's Full results line: the
// website link when a wall is held for this repo and head
// commit, the existing wording when none is. A wall read that
// fails is treated as no wall held; the comment still posts.
let wallUrl = null;
try {
  const held = await readHeldScan(record.repo, record.headSha);
  if (held.found) wallUrl = wallUrlFor(siteUrl, record.repo, record.headSha);
} catch {
  wallUrl = null;
}

const posted = await postPrCheckResult(
  {
    number: record.prNumber, title: record.title,
    headSha: record.headSha, baseSha: record.baseSha, htmlUrl: record.htmlUrl,
  },
  record.result,
  { repo: record.repo, token, installedRepos, wallUrl });

console.log(`PR #${record.prNumber} on ${record.repo} @ ${record.headSha}`);
console.log(`Outcome: ${record.result.outcome}` +
  (record.result.outcomeReason ? `, ${record.result.outcomeReason}` : ""));
if (record.result.summaryLine) console.log(`Summary: ${record.result.summaryLine}`);
if (wallUrl) console.log(`Wall: ${wallUrl}`);
if (posted.checkRun) console.log(`Check run: #${posted.checkRun.id} (${record.result.conclusion})`);
if (posted.checkError) console.log(`Check run FAILED to post: ${posted.checkError}`);
if (posted.comment) console.log(`Summary comment: #${posted.comment.id} (${posted.comment.action})`);
if (posted.commentError) console.log(`Summary comment FAILED to post: ${posted.commentError}`);
process.exit(posted.checkError || posted.commentError ? 1 : 0);
