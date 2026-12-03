#!/usr/bin/env node
// Run one hosted scan on a GitHub Actions runner and write the
// results record the wall is held as (card 37).
//
//   node tools/run-hosted-scan.js --root <dir> --repo <owner/name> \
//     --sha <commit> --out <file>
//
// <dir> is a snapshot of the target repo at <commit> (the workflow's
// fetch job checks it out; this job never holds a token and never
// reads anything outside that snapshot and this repo's engine).
// The output is the resultsRecord shape from src/hosted/hosted.js:
// the scan itself, plus the repo/commit/scan-ID it is held against
// and its counts-only launch-readiness metrics (card 63) — the
// runner's start is stamped above so the record carries the time
// this scan took to complete.
// The workflow uploads it as a run artefact under the scan's
// derived name — that artefact is the held wall §11 Option A
// describes, and src/hosted/hosted.js reads it back.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { readLocalTree } from "../src/discovery/walk-local.js";
import { scanTree } from "../src/scan/scan.js";
import { resultsRecord } from "../src/hosted/hosted.js";

const args = process.argv.slice(2);
const option = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};
const root = option("--root");
const repo = option("--repo");
const sha = option("--sha");
const out = option("--out");
if (!root || !repo || !sha || !out) {
  console.error("usage: node tools/run-hosted-scan.js --root <dir> --repo <owner/name> --sha <commit> --out <file>");
  process.exit(2);
}

const startedAt = new Date();
const scan = await scanTree(readLocalTree(root), { repo, sha });
const record = resultsRecord(scan, new Date().toISOString(), {
  startedAt: startedAt.toISOString(),
});
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(`Held scan ${record.scanId}: ${scan.label} — state ${scan.state}` +
  (scan.summaryLine ? ` — ${scan.summaryLine}` : ""));
process.exit(scan.reconciliation.ok ? 0 : 1);
