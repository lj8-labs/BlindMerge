// Hosted free-tier tests (card 37). Run with: npm test
//
// Covers the hosted path's contract with injected fakes — no
// network: the no-signup scan dispatch (only the v1 boundary
// repo, carrying only repo/sha/scan_id), the scan ID as a pure
// function of repo + commit, and the §11 Option A behaviour —
// a scan's results held against its repo and commit in the
// Actions artefact store and opened again from the same
// connection, verified to name the repo and commit they claim.
// Plus the shipped surfaces: the landing page carries the
// approved pack wording (including the §11-A sentence verbatim)
// and no pricing or signup machinery, and the workflow publishes
// the held wall under the derived artefact name.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  scanIdFor, artefactNameFor, resultsRecord, startHostedScan,
  readHeldScan, hostedScanStatus, PRIVACY_SENTENCE_A,
} from "../src/hosted/hosted.js";
import { unzipTextFiles } from "../src/hosted/zip.js";
import { DEMONSTRATION_REPO } from "../src/connect/connect.js";

const execFileAsync = promisify(execFile);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHA = "0123456789abcdef0123456789abcdef01234567";

// ---------------------------------------------------------------------------
// ZIP fixture builder (stored + deflated entries)
// ---------------------------------------------------------------------------

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = Buffer.from(entry.data, "utf8");
    const data = entry.method === 8 ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

// ---------------------------------------------------------------------------
// Fake GitHub: connect reads, dispatch, artefact list + download
// ---------------------------------------------------------------------------

function fakeGitHub({ heldRecord = null, artefactSha = SHA } = {}) {
  const calls = [];
  const scanId = scanIdFor(DEMONSTRATION_REPO, artefactSha);
  const zip = heldRecord
    ? buildZip([{ name: "scan-results.json", data: JSON.stringify(heldRecord), method: 8 }])
    : null;
  const impl = async (url, options = {}) => {
    const method = options.method ?? "GET";
    calls.push({ url, method, body: options.body ? JSON.parse(options.body) : null });
    const ok = (json, status = 200) => ({ ok: true, status, json: async () => json });
    if (method === "POST" && url.includes("/actions/workflows/")) return ok({}, 204);
    if (url.includes("/actions/artifacts/") && url.endsWith("/zip")) {
      return {
        ok: true, status: 200,
        arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength),
      };
    }
    if (url.includes("/actions/artifacts")) {
      return ok({
        artifacts: heldRecord
          ? [{ id: 7, name: artefactNameFor(scanId), expired: false }]
          : [],
      });
    }
    if (url.endsWith(`/repos/${DEMONSTRATION_REPO}`)) return ok({ default_branch: "main" });
    if (url.includes("/commits/")) return ok({ sha: SHA });
    if (url.includes("/git/trees/") && !url.includes("recursive")) {
      return ok({ tree: [{ type: "blob", path: "src/a.js", sha: "blob1" }] });
    }
    if (url.includes("/contents/")) return ok({ content: "x" });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  impl.calls = calls;
  return impl;
}

const sampleScan = {
  repo: DEMONSTRATION_REPO, sha: SHA, state: "complete",
  totals: { inputs: 3, assumptionsTested: 2, assumptionsHeld: 2 },
};

// ---------------------------------------------------------------------------
// Scan ID and the §11-A holding identity
// ---------------------------------------------------------------------------

test("scan ID is a pure function of repo and commit", () => {
  assert.equal(scanIdFor(DEMONSTRATION_REPO, SHA), scanIdFor(DEMONSTRATION_REPO, SHA));
  assert.notEqual(scanIdFor(DEMONSTRATION_REPO, SHA), scanIdFor(DEMONSTRATION_REPO, "f".repeat(40)));
  assert.equal(artefactNameFor(scanIdFor(DEMONSTRATION_REPO, SHA)),
    `blindmerge-scan-lj8-labs-blindmerge-${SHA}`);
});

test("the §11 sentence shipped is Option A, verbatim from the approved pack", () => {
  assert.equal(PRIVACY_SENTENCE_A,
    "Scan results are held in BlindMerge against the repo and commit they came from, " +
    "so the wall for a scan can be opened again from the same connection. " +
    "Your repo itself is never copied into BlindMerge as a place your code is edited " +
    "or stored for editing.");
});

test("results record carries the identity it is held against", () => {
  const record = resultsRecord(sampleScan, "2026-12-02T00:00:00.000Z");
  assert.equal(record.repo, DEMONSTRATION_REPO);
  assert.equal(record.sha, SHA);
  assert.equal(record.scanId, scanIdFor(DEMONSTRATION_REPO, SHA));
});

// ---------------------------------------------------------------------------
// No-signup dispatch
// ---------------------------------------------------------------------------

test("start refuses a repo outside the v1 boundary before any request", async () => {
  const fetchImpl = fakeGitHub();
  const result = await startHostedScan(
    { repo: "someone/else" }, { token: "t", fetchImpl });
  assert.equal(result.started, false);
  assert.match(result.reason, /outside the v1 scope/);
  assert.equal(fetchImpl.calls.length, 0);
});

test("start dispatches only repo, sha and scan_id — no visitor identity exists to send", async () => {
  const fetchImpl = fakeGitHub();
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO, sha: SHA }, { token: "t", fetchImpl });
  assert.equal(result.started, true);
  assert.equal(result.scanId, scanIdFor(DEMONSTRATION_REPO, SHA));
  const dispatch = fetchImpl.calls.find((c) => c.method === "POST");
  assert.ok(dispatch.url.endsWith("/actions/workflows/blindmerge-scan.yml/dispatches"));
  assert.deepEqual(dispatch.body.inputs, {
    repo: DEMONSTRATION_REPO, sha: SHA, scan_id: result.scanId,
  });
  assert.deepEqual(Object.keys(dispatch.body).sort(), ["inputs", "ref"]);
});

test("start refuses a caller-supplied sha that is not a commit SHA before any request", async () => {
  const fetchImpl = fakeGitHub();
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO, sha: "not-a-commit!" }, { token: "t", fetchImpl });
  assert.equal(result.started, false);
  assert.match(result.reason, /does not look like a commit/);
  assert.equal(fetchImpl.calls.length, 0);
});

test("start resolves HEAD under BLINDMERGE_GITHUB_TOKEN, not the dispatch token, when they differ", async () => {
  const previous = process.env.BLINDMERGE_GITHUB_TOKEN;
  process.env.BLINDMERGE_GITHUB_TOKEN = "github-token";
  try {
    const seen = [];
    const base = fakeGitHub();
    const fetchImpl = async (url, options = {}) => {
      seen.push({ url, authorization: options.headers?.Authorization ?? null });
      return base(url, options);
    };
    const result = await startHostedScan(
      { repo: DEMONSTRATION_REPO }, { token: "dispatch-token", fetchImpl });
    assert.equal(result.started, true);
    const connectCall = seen.find((c) => c.url.endsWith(`/repos/${DEMONSTRATION_REPO}`));
    assert.equal(connectCall.authorization, "Bearer github-token");
    const dispatch = seen.find((c) => c.url.includes("/actions/workflows/"));
    assert.equal(dispatch.authorization, "Bearer dispatch-token");
  } finally {
    if (previous === undefined) delete process.env.BLINDMERGE_GITHUB_TOKEN;
    else process.env.BLINDMERGE_GITHUB_TOKEN = previous;
  }
});

test("start resolves the commit through the same connection when none is named", async () => {
  const fetchImpl = fakeGitHub();
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO }, { token: "t", fetchImpl });
  assert.equal(result.started, true);
  assert.equal(result.sha, SHA);
});

// ---------------------------------------------------------------------------
// §11-A: the held wall, opened again from the same connection
// ---------------------------------------------------------------------------

test("a held wall is reopened by repo and commit alone", async () => {
  const record = resultsRecord(sampleScan, "2026-12-02T00:00:00.000Z");
  const fetchImpl = fakeGitHub({ heldRecord: record });
  const held = await readHeldScan(DEMONSTRATION_REPO, SHA, { token: "t", fetchImpl });
  assert.equal(held.found, true);
  assert.equal(held.record.scan.totals.inputs, 3);
  const status = await hostedScanStatus(DEMONSTRATION_REPO, SHA,
    { token: "t", fetchImpl: fakeGitHub({ heldRecord: record }) });
  assert.equal(status.state, "complete");
});

test("no held wall yet reports queued, in plain language", async () => {
  const status = await hostedScanStatus(DEMONSTRATION_REPO, SHA,
    { token: "t", fetchImpl: fakeGitHub() });
  assert.equal(status.state, "queued");
  assert.equal(status.scanId, scanIdFor(DEMONSTRATION_REPO, SHA));
});

test("a corrupt held artefact returns found:false in plain language, never a throw", async () => {
  const record = resultsRecord(sampleScan, "2026-12-02T00:00:00.000Z");
  const base = fakeGitHub({ heldRecord: record });
  const fetchImpl = async (url, options = {}) => {
    if (url.endsWith("/zip")) {
      return {
        ok: true, status: 200,
        arrayBuffer: async () => new TextEncoder().encode("this is not a zip").buffer,
      };
    }
    return base(url, options);
  };
  const held = await readHeldScan(DEMONSTRATION_REPO, SHA, { token: "t", fetchImpl });
  assert.equal(held.found, false);
  assert.match(held.reason, /could not be read/);
});

test("a record naming a different commit is never shown for this one", async () => {
  const record = resultsRecord({ ...sampleScan, sha: "f".repeat(40) }, "2026-12-02T00:00:00.000Z");
  const fetchImpl = fakeGitHub({ heldRecord: record, artefactSha: SHA });
  const held = await readHeldScan(DEMONSTRATION_REPO, SHA, { token: "t", fetchImpl });
  assert.equal(held.found, false);
});

test("the artefact reader handles stored and deflated entries", () => {
  const zip = buildZip([
    { name: "a.txt", data: "stored text", method: 0 },
    { name: "b.txt", data: "deflated text, deflated text, deflated text", method: 8 },
  ]);
  const files = unzipTextFiles(zip);
  assert.equal(files.get("a.txt"), "stored text");
  assert.match(files.get("b.txt"), /deflated text/);
});

// ---------------------------------------------------------------------------
// The Actions-side scan tool produces a held record end to end
// ---------------------------------------------------------------------------

test("run-hosted-scan writes a results record for a real tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "blindmerge-hosted-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "math.js"),
    "export function add(a, b) { return a + b; }\n");
  const out = join(root, "results", "scan-results.json");
  await execFileAsync(process.execPath, [
    join(repoRoot, "tools", "run-hosted-scan.js"),
    "--root", root, "--repo", DEMONSTRATION_REPO, "--sha", SHA, "--out", out,
  ]);
  const record = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(record.repo, DEMONSTRATION_REPO);
  assert.equal(record.sha, SHA);
  assert.equal(record.scanId, scanIdFor(DEMONSTRATION_REPO, SHA));
  assert.equal(record.scan.counts.scanned, 1);
  assert.ok(record.scan.totals.inputs > 0);
  // Card 63: the record carries its counts-only metrics and the
  // runner's start stamp, so the time to this completed scan is
  // arithmetic on the record itself.
  assert.equal(record.metrics.completed, true);
  assert.equal(record.metrics.functions.scanned, 1);
  assert.equal(typeof record.metrics.durationMs, "number");
  assert.ok(record.startedAt);
  assert.ok(!JSON.stringify(record.metrics).includes("math.js"));
});

// ---------------------------------------------------------------------------
// Shipped surfaces: approved wording, workflow, host config
// ---------------------------------------------------------------------------

test("landing page carries the approved wording and no pricing or signup machinery", () => {
  const html = readFileSync(join(repoRoot, "index.html"), "utf8");
  assert.ok(html.includes("Your AI wrote it. Did anyone check it?"));
  assert.ok(html.includes("Run your first scan — free, no signup"));
  assert.ok(html.includes(PRIVACY_SENTENCE_A));
  assert.ok(!html.includes("Pricing"));
  assert.ok(!/notify me/i.test(html));
  assert.ok(!/unlimited/i.test(html));
  assert.ok(!html.includes('type="email"'));
});

test("scan page carries the connect, queued and disconnect wording", () => {
  const html = readFileSync(join(repoRoot, "scan.html"), "utf8");
  for (const line of [
    "Connect a repo",
    "Connect with GitHub",
    "Choose a repo to scan",
    "Scan this repo",
    "Your scan is queued. It will start automatically — you don't need to stay on this page.",
    "Read-only. Nothing in your repo is being changed. You can leave this page — the scan keeps running and the wall will be here when you come back.",
    "BlindMerge will stop checking PRs in this repo straight away.",
    "Keep connected",
    "Scan again",
    "Scanning again… The wall below is the previous scan until the new one finishes.",
  ]) {
    assert.ok(html.includes(line), `scan.html is missing: ${line}`);
  }
});

test("the workflow publishes the held wall under the derived artefact name", () => {
  // The workflow is staged at the repo root (blindmerge-scan.workflow.yml)
  // until the lj8-builder app holds the Workflows permission needed to
  // push it into .github/workflows/ — see the file's own header.
  const yml = readFileSync(join(repoRoot, "blindmerge-scan.workflow.yml"), "utf8");
  assert.ok(yml.includes("workflow_dispatch"));
  assert.ok(yml.includes("name: blindmerge-${{ inputs.scan_id }}"));
  assert.ok(yml.includes("retention-days: 90"));
  assert.ok(yml.includes("tools/run-hosted-scan.js"));
  assert.ok(yml.includes("outside the v1 scope"));
  const config = JSON.parse(readFileSync(join(repoRoot, "vercel.json"), "utf8"));
  assert.equal(config.cleanUrls, true);
});
