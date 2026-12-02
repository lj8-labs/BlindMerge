#!/usr/bin/env node
// Verify discovery against a scan corpus ground truth.
//
//   node tools/verify-discovery.js <corpus-version-dir>
//
// <corpus-version-dir> holds expected-discovery.json and the package
// folders it names (for example ~/workspace/blindmerge/scan-corpus/v1).
// The corpus root for paths in the ground truth is that directory:
// each entry's file is "<package>/src/..." relative to it.
//
// Compares, per function: discovered or not, eligible split, and —
// for ineligible functions — that a reason is present. Eligibility
// mismatches and missing functions are listed one by one. Exits 1
// when anything disagrees; the internal-helper policy is the one
// stated in src/discovery/discover.js (internals are discovered and
// classified, marked exported: false).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readLocalTree } from "../src/discovery/walk-local.js";
import { discoverInTree } from "../src/discovery/discover.js";

const root = process.argv[2];
if (!root) {
  console.error("usage: node tools/verify-discovery.js <corpus-version-dir>");
  process.exit(2);
}

const expected = JSON.parse(readFileSync(join(root, "expected-discovery.json"), "utf8"));
// When the corpus ships a manifest, the corpus is its listed package
// files; harness files at the version root (verify.js itself among
// them) are not part of the corpus and are not walked.
let tree = readLocalTree(root);
try {
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  if (Array.isArray(manifest.packages)) {
    const listed = new Set();
    for (const pkg of manifest.packages) {
      for (const file of pkg.files ?? []) listed.add(`${pkg.name}/${file}`);
    }
    tree = tree.filter((file) => listed.has(file.path));
  }
} catch { /* no manifest: walk everything */ }
const result = discoverInTree(tree);
const byKey = new Map(result.functions.map((f) => [`${f.file}::${f.name}`, f]));

let failures = 0;
for (const entry of expected.functions) {
  const found = byKey.get(`${entry.file}::${entry.name}`);
  if (!found) {
    console.log(`MISSING  ${entry.file} :: ${entry.name} (expected ${entry.eligible ? "eligible" : "ineligible"})`);
    failures += 1;
    continue;
  }
  if (found.eligible !== entry.eligible) {
    console.log(`SPLIT    ${entry.file} :: ${entry.name} — expected ${entry.eligible ? "eligible" : "ineligible"}, ` +
      `got ${found.eligible ? "eligible" : `ineligible (${found.reason})`}`);
    failures += 1;
    continue;
  }
  if (found.exported !== entry.exported) {
    console.log(`EXPORT   ${entry.file} :: ${entry.name} — expected exported=${entry.exported}, got ${found.exported}`);
    failures += 1;
  }
  if (!entry.eligible && !found.reason) {
    console.log(`NOREASON ${entry.file} :: ${entry.name} — ineligible with no reason`);
    failures += 1;
  }
}
const expectedKeys = new Set(expected.functions.map((e) => `${e.file}::${e.name}`));
for (const found of result.functions) {
  if (!expectedKeys.has(`${found.file}::${found.name}`)) {
    console.log(`EXTRA    ${found.file} :: ${found.name} (${found.eligible ? "eligible" : "ineligible"})`);
    failures += 1;
  }
}

console.log(`\nDiscovery: ${result.functions.length} discovered, ` +
  `${result.eligible.length} eligible, ${result.ineligible.length} ineligible, ` +
  `${result.anonymousCallbacks} anonymous callbacks counted`);
console.log(`Ground truth: ${expected.totals.functionsListed} listed, ` +
  `${expected.totals.eligibleExported} eligible exported, ` +
  `${expected.totals.eligibleInternal} eligible internal, ${expected.totals.ineligible} ineligible`);
console.log(`Reconciliation ok: ${result.reconciliation.ok}`);
console.log(failures === 0 ? "MATCH: discovery matches the ground truth" : `${failures} disagreement(s)`);
process.exit(failures === 0 && result.reconciliation.ok ? 0 : 1);
