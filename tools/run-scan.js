#!/usr/bin/env node
// Run a full scan over a local tree and print its accounting.
//
//   node tools/run-scan.js <dir> [--cap N] [--max-functions N]
//
// <dir> is a local tree in the shape readLocalTree reads — a test
// fixture, or the card 45 scan corpus used as one (§2 C6). When the
// directory holds corpus version folders (v1/, v2/ each with a
// manifest.json), the scan covers exactly the files their manifests
// list, the same set tools/verify-discovery.js checks.
//
// Prints the S4 accounting, the S5 reconciliation outcome, the
// aggregate summary line, and one line per scanned function with
// its own summary line. Exits 1 when the scan does not reconcile.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readLocalTree } from "../src/discovery/walk-local.js";
import { scanTree } from "../src/scan/scan.js";

const args = process.argv.slice(2);
const root = args[0];
if (!root) {
  console.error("usage: node tools/run-scan.js <dir> [--cap N] [--max-functions N]");
  process.exit(2);
}
const option = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : Number(args[at + 1]);
};

let files;
const versions = ["v1", "v2"].filter((v) => existsSync(join(root, v, "manifest.json")));
if (versions.length > 0) {
  files = [];
  for (const version of versions) {
    const versionRoot = join(root, version);
    const manifest = JSON.parse(readFileSync(join(versionRoot, "manifest.json"), "utf8"));
    const listed = new Set();
    for (const pkg of manifest.packages) {
      for (const file of pkg.files ?? []) listed.add(`${pkg.name}/${file}`);
    }
    for (const file of readLocalTree(versionRoot)) {
      if (listed.has(file.path)) files.push({ path: `${version}/${file.path}`, source: file.source });
    }
  }
} else {
  files = readLocalTree(root);
}

const scan = await scanTree(files, {
  repo: "BlindMerge scan corpus (local fixture)",
  batteryCap: option("--cap"),
  maxFunctions: option("--max-functions"),
});

console.log(`Scan of ${scan.label}`);
console.log(`State: ${scan.state}${scan.partialReasons.length ? ` (${scan.partialReasons.join(", ")})` : ""}`);
console.log(`Files: ${scan.files.walked} walked, ${scan.files.scanned} scanned for functions, ` +
  `${scan.files.skipped.length} skipped, ${scan.files.notWalked} not walked`);
console.log(`Functions: ${scan.counts.discovered} discovered, ${scan.counts.eligible} eligible, ` +
  `${scan.counts.scanned} scanned, ${scan.counts.notScanned} not scanned, ` +
  `${scan.counts.ineligible} ineligible, ${scan.counts.anonymousCallbacks} anonymous callbacks counted`);
console.log(`Reconciliation: discovered = eligible + ineligible (${scan.reconciliation.discoveredOk}), ` +
  `eligible = scanned + not scanned (${scan.reconciliation.eligibleOk})`);
if (scan.summaryLine) console.log(`Overall: ${scan.summaryLine}`);
for (const fn of scan.scanned) {
  console.log(`  ${fn.file} :: ${fn.name} — ${fn.summaryLine}` +
    (fn.support.unresolved.length ? ` [names not included: ${fn.support.unresolved.join(", ")}]` : ""));
}
for (const fn of scan.notScanned) {
  console.log(`  NOT SCANNED ${fn.file} :: ${fn.name} — ${fn.reason}${fn.detail ? `: ${fn.detail}` : ""}`);
}
if (scan.failure) console.log(scan.failure);
process.exit(scan.reconciliation.ok ? 0 : 1);
