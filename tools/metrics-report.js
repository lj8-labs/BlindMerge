#!/usr/bin/env node
// Launch-readiness metrics readout for the hosted free tier
// (card 63, C-B4; the readout Design & Growth's C-D4 template
// consumes).
//
//   node tools/metrics-report.js <record.json> [<record.json> ...]
//   node tools/metrics-report.js --api
//
// With record files: each file is one held results record (the
// scan-results.json an artefact holds), aggregated exactly as
// written. With --api: the held records are read back from the
// Actions artefact store through src/hosted/hosted.js, under a
// short-lived installation token minted from the BlindMerge
// GitHub App (env contract in src/hosted/app-token.js), and
// the scans-started count is read
// from the scan workflow's runs — the dispatch source. Caveat on
// that count: it is workflow runs, so a manual re-run of an
// existing scan run inflates it relative to actual dispatches —
// read "started" as runs, not distinct scans. Without --api the
// started count is unknown and reported as null: it is never
// reconstructed from completed records.
//
// Output is counts and rates with their denominators, JSON on
// stdout. Counts only — a record's metrics summary is all this
// tool reads; scan contents never reach the output.

import { readFileSync } from "node:fs";
import { aggregateMetrics } from "../src/hosted/metrics.js";
import {
  SERVICE_REPO, countScanStarts, RESULTS_FILENAME,
} from "../src/hosted/hosted.js";
import { mintInstallationToken } from "../src/hosted/app-token.js";
import { unzipTextFiles } from "../src/hosted/zip.js";

const args = process.argv.slice(2);

function report(records, scansStarted) {
  const aggregate = aggregateMetrics(records, { scansStarted });
  console.log(JSON.stringify(aggregate, null, 2));
}

if (args.includes("--api")) {
  // One minted installation token for this readout run (card
  // 80): the tool holds no standing token, and the minted one
  // is used only in the Authorization headers below and in the
  // countScanStarts call — never printed.
  const minted = await mintInstallationToken();
  if (!minted.configured) {
    console.error(minted.reason);
    process.exit(2);
  }
  const token = minted.token;
  // Artefacts are listed with the same bounded paging the wall
  // reader uses; every held-scan artefact's record is downloaded
  // and parsed here (the hosted reader addresses one scan at a
  // time; a readout needs them all, so the listing is repeated
  // here against the same API shape). The paging is capped at 10
  // pages (1,000 artefacts); hitting the cap with a full page is
  // reported on stderr below, never silently undercounted.
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const records = [];
  let page = 1;
  let done = false;
  while (page <= 10 && !done) {
    const res = await fetch(
      `https://api.github.com/repos/${SERVICE_REPO}/actions/artifacts?per_page=100&page=${page}`,
      { headers });
    if (!res.ok) {
      console.error(`GitHub replied with status ${res.status} listing artefacts.`);
      process.exit(1);
    }
    const data = await res.json();
    const list = data.artifacts ?? [];
    for (const artefact of list) {
      if (artefact.expired || !artefact.name.startsWith("blindmerge-scan-")) continue;
      const zipRes = await fetch(
        `https://api.github.com/repos/${SERVICE_REPO}/actions/artifacts/${artefact.id}/zip`,
        { headers });
      if (!zipRes.ok) continue;
      try {
        const files = unzipTextFiles(await zipRes.arrayBuffer());
        const text = files.get(RESULTS_FILENAME);
        if (text) records.push(JSON.parse(text));
      } catch { /* a damaged artefact is skipped, never guessed at */ }
    }
    if (list.length < 100) done = true;
    page += 1;
  }
  if (!done) {
    console.error("warning: the artefact listing stopped at the 10-page cap " +
      "(1,000 artefacts) on a full page — if more held records exist beyond " +
      "the cap, they are not counted in this readout.");
  }
  report(records, await countScanStarts({ token }));
} else {
  if (args.length === 0) {
    console.error("usage: node tools/metrics-report.js <record.json> [...] | --api");
    process.exit(2);
  }
  const records = args.map((path) => JSON.parse(readFileSync(path, "utf8")));
  report(records, null);
}
