#!/usr/bin/env node
// Run one hosted PR check on a GitHub Actions runner and write
// the two records it produces (card 114, PR 2).
//
//   node tools/run-hosted-pr-check.js --root <dir> --out <dir>
//
// <dir> is the fetch job's output: pr.json (the PR's identity
// and changed-file list) plus base/ and head/ snapshots of the
// PR's repo at its base and head commits. This job never holds
// a token and never reads anything outside those snapshots and
// this repo's engine, the same isolation the hosted scan's
// execute job runs under.
//
// Two records come out:
//   <out>/scan-results.json: the PR check's held wall, the
//     resultsRecord shape (src/pr/wall.js builds it from the
//     check result), published by the workflow as a run artefact
//     under the scan ID derived from the repo and head commit,
//     the same name and store a scan's wall is held under, so
//     the wall opens at /scan?repo=...&sha=<head> exactly like a
//     scan's, which is what the summary comment links to.
//   <out>/pr-check.json: the report record, the PR's identity
//     and the full check result, which the workflow's report job
//     downloads and posts (the check run and the summary
//     comment) under the BlindMerge app identity. The result is
//     recorded, never re-run: the posting renders exactly what
//     was checked here.
//
// The trees are read the way the API path reads them
// (src/pr/github.js readJsTreeAtSha): JavaScript files only,
// node_modules excluded. Exits 1 when the result's own
// accounting does not reconcile, mirroring run-hosted-scan.js:
// a check outcome (pass, fail, or no verdict) is data in the
// records, never a process failure.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readLocalTree } from "../src/discovery/walk-local.js";
import { findChangedFunctions } from "../src/pr/changed.js";
import { checkChangedFunctions, couldNotRunResult } from "../src/pr/check.js";
import { prCheckResultsRecord } from "../src/pr/wall.js";

const args = process.argv.slice(2);
const option = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};
const root = option("--root");
const out = option("--out");
if (!root || !out) {
  console.error("usage: node tools/run-hosted-pr-check.js --root <dir> --out <dir>");
  process.exit(2);
}

const startedAt = new Date();
const pr = JSON.parse(readFileSync(join(root, "pr.json"), "utf8"));

const jsOnly = (files) => files.filter((file) =>
  /\.(?:js|mjs|cjs)$/i.test(file.path) &&
  !file.path.split("/").includes("node_modules"));
const baseFiles = jsOnly(readLocalTree(join(root, "base")));
const headFiles = jsOnly(readLocalTree(join(root, "head")));

let result;
try {
  const info = findChangedFunctions({
    baseFiles, headFiles, changedFiles: pr.changedFiles,
  });
  result = await checkChangedFunctions(
    { changed: info.changed, notChanged: info.notChanged, headFiles }, {});
} catch (err) {
  result = couldNotRunResult(err && err.message ? err.message : String(err));
}

const completedAt = new Date().toISOString();
const wallRecord = prCheckResultsRecord(result, {
  repo: pr.repo,
  sha: pr.headSha,
  prNumber: pr.prNumber,
  filesWalked: headFiles.length,
}, completedAt, { startedAt: startedAt.toISOString() });

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "scan-results.json"), JSON.stringify(wallRecord, null, 2));
writeFileSync(join(out, "pr-check.json"), JSON.stringify({
  repo: pr.repo,
  prNumber: pr.prNumber,
  title: pr.title,
  htmlUrl: pr.htmlUrl,
  headSha: pr.headSha,
  baseSha: pr.baseSha,
  result,
}, null, 2));
console.log(`PR check ${wallRecord.scanId}: PR #${pr.prNumber} on ${pr.repo}, outcome ${result.outcome}` +
  (result.summaryLine ? `, ${result.summaryLine}` : ""));
process.exit(result.reconciliation.ok ? 0 : 1);
