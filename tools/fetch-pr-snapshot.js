#!/usr/bin/env node
// Fetch what a hosted PR check will run on (card 114, PR 2).
// Runs in the scan workflow's fetch job on a pr-check dispatch,
// which runs no scanned code.
//
//   BLINDMERGE_APP_PRIVATE_KEY=<app private key> \
//     node tools/fetch-pr-snapshot.js --repo <owner/name> \
//       --pr <number> --installation <installation id> \
//       --out <dir>
//
// This is the PR check's installed-repo guard, the counterpart
// of tools/fetch-target-snapshot.js for scans: it mints a
// short-lived token for the named installation from the app
// private key in this job's environment (an Actions secret on
// the service repo, a deployment step), reads that
// installation's repository list back from GitHub, and refuses,
// in plain language and before any download, when the repo is
// not in it: the refusal is the run's log line, and nothing
// else in the run happens. Only then does it read the PR (head
// and base commits, the changed-file list) under the same
// token and download the snapshots of both trees at their exact
// commits.
//
// The token lives only in this process's memory: it is never
// printed, never written to disk, and never passed to the
// execute job, which receives only the snapshots and the PR
// record (pr.json: the PR's identity and changed-file list, no
// credentials). The PR's head commit is appended to
// $GITHUB_OUTPUT as `sha` when that file is set, as the scan
// fetch does, and printed on stdout as a plain status line
// either way.

import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { listInstallationRepos, notInstalledReason } from "../src/hosted/installation.js";
import { getPullRequest, listPullRequestFiles } from "../src/pr/github.js";

const args = process.argv.slice(2);
const option = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};
const repo = option("--repo");
const prNumber = Number(option("--pr"));
const installation = option("--installation");
const out = option("--out");
if (!repo || !prNumber || !installation || !out) {
  console.error("usage: node tools/fetch-pr-snapshot.js --repo <owner/name> --pr <number> --installation <id> --out <dir>");
  process.exit(2);
}

const API_BASE = "https://api.github.com";

function fail(reason) {
  console.error(`Refused: ${reason}`);
  process.exit(1);
}

// The installed-repo check first: no read or download of any
// kind happens for a repo the named installation cannot see.
const listed = await listInstallationRepos(installation);
if (!listed.ok) fail(listed.reason);
if (!listed.repos.some((entry) => entry.fullName === repo)) {
  fail(notInstalledReason(repo));
}
const token = listed.token;
const installedRepos = listed.repos.map((entry) => entry.fullName);

let pr;
let changedFiles;
try {
  const apiOptions = { repo, token, fetchImpl: globalThis.fetch, installedRepos };
  pr = await getPullRequest(prNumber, apiOptions);
  changedFiles = await listPullRequestFiles(prNumber, apiOptions);
} catch (err) {
  fail(`the pull request could not be read: ${err && err.message ? err.message : String(err)}`);
}

async function downloadTree(sha, dir) {
  const archive = await fetch(`${API_BASE}/repos/${repo}/zipball/${sha}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!archive.ok) {
    fail(`GitHub replied with status ${archive.status} while downloading ${repo} at ${sha}.`);
  }
  const staging = mkdtempSync(join(tmpdir(), "blindmerge-pr-snapshot-"));
  try {
    const zipPath = join(staging, "repo.zip");
    writeFileSync(zipPath, Buffer.from(await archive.arrayBuffer()));
    const extracted = join(staging, "extracted");
    mkdirSync(extracted);
    execFileSync("unzip", ["-q", zipPath, "-d", extracted]);
    // The archive wraps everything in one top-level folder named
    // for the repo and commit; the snapshot is its contents.
    const entries = readdirSync(extracted, { withFileTypes: true });
    const source = entries.length === 1 && entries[0].isDirectory()
      ? join(extracted, entries[0].name)
      : extracted;
    mkdirSync(dir, { recursive: true });
    cpSync(source, dir, { recursive: true });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

mkdirSync(out, { recursive: true });
await downloadTree(pr.baseSha, join(out, "base"));
await downloadTree(pr.headSha, join(out, "head"));
writeFileSync(join(out, "pr.json"), JSON.stringify({
  repo,
  prNumber: pr.number,
  title: pr.title,
  htmlUrl: pr.htmlUrl,
  headSha: pr.headSha,
  baseSha: pr.baseSha,
  headRef: pr.headRef,
  baseRef: pr.baseRef,
  changedFiles,
}, null, 2));

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `sha=${pr.headSha}\n`);
}
console.log(`Fetched PR #${pr.number} on ${repo} at ${pr.headSha} for installation ${installation}.`);
