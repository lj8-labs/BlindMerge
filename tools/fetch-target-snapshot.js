#!/usr/bin/env node
// Fetch the snapshot of the repo a hosted scan will run on
// (card 114). Runs in the scan workflow's fetch job, which runs
// no scanned code.
//
//   BLINDMERGE_APP_PRIVATE_KEY=<app private key> \
//     node tools/fetch-target-snapshot.js --repo <owner/name> \
//       --installation <installation id> [--sha <commit>] \
//       --out <dir>
//
// This tool is the workflow's installed-repo guard, replacing
// the old v1 single-repo guard step: it mints a short-lived
// token for the named installation from the app private key in
// this job's environment (an Actions secret on the service
// repo, a deployment step), reads that installation's
// repository list back from GitHub, and refuses, in plain
// language and before any download, when the repo is not in it.
// Only then does it download the repo snapshot at the exact
// commit, using the same installation token. The token lives
// only in this process's memory: it is never printed, never
// written to disk, and never passed to the execute job, which
// receives only the snapshot artefact.
//
// The resolved commit is appended to $GITHUB_OUTPUT as `sha`
// when that file is set (the workflow reads the execute job's
// held identity from it), and printed on stdout as a plain
// status line either way.

import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { verifyInstalledRepo } from "../src/hosted/installation.js";

const args = process.argv.slice(2);
const option = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};
const repo = option("--repo");
const installation = option("--installation");
const out = option("--out");
let sha = option("--sha") || null;
if (!repo || !installation || !out) {
  console.error("usage: node tools/fetch-target-snapshot.js --repo <owner/name> --installation <id> [--sha <commit>] --out <dir>");
  process.exit(2);
}

const API_BASE = "https://api.github.com";

function fail(reason) {
  console.error(`Refused: ${reason}`);
  process.exit(1);
}

// The installed-repo check first: no download of any kind
// happens for a repo the named installation cannot see.
const check = await verifyInstalledRepo(repo, installation);
if (!check.installed) fail(check.reason);
const token = check.token;

async function getJson(url) {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    fail(`GitHub replied with status ${response.status} while reading ${repo}.`);
  }
  return response.json();
}

if (!sha) {
  const meta = await getJson(`${API_BASE}/repos/${repo}`);
  const head = await getJson(
    `${API_BASE}/repos/${repo}/commits/${encodeURIComponent(meta.default_branch)}`);
  sha = head.sha;
}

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
const staging = mkdtempSync(join(tmpdir(), "blindmerge-snapshot-"));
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
  mkdirSync(out, { recursive: true });
  cpSync(source, out, { recursive: true });
} finally {
  rmSync(staging, { recursive: true, force: true });
}

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
}
console.log(`Fetched ${repo} at ${sha} for installation ${installation}.`);
