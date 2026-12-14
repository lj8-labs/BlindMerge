// Hosted tests. Run with: npm test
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
import { readFileSync, existsSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { generateKeyPairSync } from "node:crypto";
import { builtinModules } from "node:module";

import {
  scanIdFor, artefactNameFor, resultsRecord, startHostedScan,
  readHeldScan, heldWallForRepo, hostedScanStatus, hostedConnect, PRIVACY_SENTENCE_A,
} from "../src/hosted/hosted.js";
import { unzipTextFiles } from "../src/hosted/zip.js";
import { DEMONSTRATION_REPO } from "../src/connect/connect.js";
import connectHandler from "../api/connect.js";
import scanHandler from "../api/scan.js";
import wallHandler from "../api/wall.js";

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

test("start refuses a repo BlindMerge is not installed on before any request", async () => {
  const fetchImpl = fakeGitHub();
  const result = await startHostedScan(
    { repo: "someone/else" }, { token: "t", fetchImpl });
  assert.equal(result.started, false);
  assert.match(result.reason, /not one of the repos BlindMerge is installed on/);
  assert.equal(fetchImpl.calls.length, 0);
});

test("start dispatches repo, sha, scan_id and the installation: no visitor identity exists to send", async () => {
  const fetchImpl = fakeGitHub();
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO, sha: SHA }, { token: "t", fetchImpl });
  assert.equal(result.started, true);
  assert.equal(result.scanId, scanIdFor(DEMONSTRATION_REPO, SHA));
  const dispatch = fetchImpl.calls.find((c) => c.method === "POST");
  assert.ok(dispatch.url.endsWith("/actions/workflows/blindmerge-scan.yml/dispatches"));
  assert.deepEqual(dispatch.body.inputs, {
    repo: DEMONSTRATION_REPO, sha: SHA, scan_id: result.scanId,
    installation_id: "189016655",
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

test("start uses one hosted identity for HEAD resolution and dispatch", async () => {
  // There is a single identity — a short-lived
  // installation token minted from the BlindMerge GitHub App —
  // where the earlier split (a read token for connect, a
  // separate dispatch token) used to be. One resolution serves
  // both calls.
  let providerCalls = 0;
  const seen = [];
  const base = fakeGitHub();
  const fetchImpl = async (url, options = {}) => {
    seen.push({ url, authorization: options.headers?.Authorization ?? null });
    return base(url, options);
  };
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO },
    {
      tokenProvider: async () => { providerCalls += 1; return "app-token"; },
      fetchImpl,
    });
  assert.equal(result.started, true);
  assert.equal(providerCalls, 1);
  const connectCall = seen.find((c) => c.url.endsWith(`/repos/${DEMONSTRATION_REPO}`));
  assert.equal(connectCall.authorization, "Bearer app-token");
  const dispatch = seen.find((c) => c.url.includes("/actions/workflows/"));
  assert.equal(dispatch.authorization, "Bearer app-token");
});

// ---------------------------------------------------------------------------
// The hosted functions mint from the BlindMerge app
// ---------------------------------------------------------------------------

// A throwaway keypair for the minting path, generated inside
// this test run only — not the app's real key (none exists
// yet), never written anywhere.
const throwawayKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" });

// The fake GitHub above, plus the app token exchange: a POST to
// the installation endpoint (recognised before the workflow
// dispatch POST) is answered with a fixed minted token, and the
// app JWT it carried is recorded for inspection.
function fakeGitHubWithMint() {
  const base = fakeGitHub();
  const exchanges = [];
  const impl = async (url, options = {}) => {
    if ((options.method ?? "GET") === "POST" && url.includes("/app/installations/")) {
      exchanges.push({ url, authorization: options.headers?.Authorization ?? null });
      return {
        ok: true, status: 201,
        json: async () => ({ token: "minted-token", expires_at: "2026-12-04T14:00:00Z" }),
      };
    }
    return base(url, options);
  };
  impl.calls = base.calls;
  impl.exchanges = exchanges;
  return impl;
}

test("start mints its token from the app env contract when no token is supplied", async () => {
  const fetchImpl = fakeGitHubWithMint();
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO, sha: SHA },
    { env: { BLINDMERGE_APP_PRIVATE_KEY: throwawayKey }, fetchImpl });
  assert.equal(result.started, true);
  assert.equal(fetchImpl.exchanges.length, 1);
  assert.equal(fetchImpl.exchanges[0].url,
    "https://api.github.com/app/installations/189016655/access_tokens");
  const jwt = fetchImpl.exchanges[0].authorization.replace("Bearer ", "");
  const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
  assert.equal(payload.iss, "6058513");
  const dispatch = fetchImpl.calls.find((c) => c.method === "POST");
  assert.ok(dispatch.url.includes("/actions/workflows/"));
});

test("the dispatch itself carries the minted token", async () => {
  const seen = [];
  const base = fakeGitHubWithMint();
  const fetchImpl = async (url, options = {}) => {
    seen.push({ url, method: options.method ?? "GET", authorization: options.headers?.Authorization ?? null });
    return base(url, options);
  };
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO, sha: SHA },
    { env: { BLINDMERGE_APP_PRIVATE_KEY: throwawayKey }, fetchImpl });
  assert.equal(result.started, true);
  const dispatch = seen.find((c) => c.method === "POST" && c.url.includes("/actions/workflows/"));
  assert.equal(dispatch.authorization, "Bearer minted-token");
});

test("with the app identity not configured, every hosted entry point fails cleanly and calls nothing", async () => {
  const noCall = async () => { throw new Error("no GitHub call may be made"); };
  const env = {}; // no BLINDMERGE_APP_PRIVATE_KEY — the not-configured state
  const started = await startHostedScan(
    { repo: DEMONSTRATION_REPO, sha: SHA }, { env, fetchImpl: noCall });
  assert.equal(started.started, false);
  assert.match(started.reason, /not configured/);
  const connection = await hostedConnect({}, { env, fetchImpl: noCall });
  assert.equal(connection.connected, false);
  assert.match(connection.reason, /not configured/);
  const held = await readHeldScan(DEMONSTRATION_REPO, SHA, { env, fetchImpl: noCall });
  assert.equal(held.found, false);
  assert.match(held.reason, /not configured/);
});

test("start resolves the commit through the same connection when none is named", async () => {
  const fetchImpl = fakeGitHub();
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO }, { token: "t", fetchImpl });
  assert.equal(result.started, true);
  assert.equal(result.sha, SHA);
});

test("start serves a wall already held for the repo and commit instead of dispatching again", async () => {
  const record = resultsRecord(sampleScan, "2026-12-02T00:00:00.000Z");
  const fetchImpl = fakeGitHub({ heldRecord: record });
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO, sha: SHA }, { token: "t", fetchImpl });
  assert.equal(result.started, true);
  assert.equal(result.alreadyHeld, true);
  assert.equal(result.scanId, scanIdFor(DEMONSTRATION_REPO, SHA));
  assert.ok(!fetchImpl.calls.some((c) => c.method === "POST"),
    "no dispatch may be sent when the wall is already held");
});

// ---------------------------------------------------------------------------
// The api handlers: an unexpected throw becomes JSON, not a 500
// ---------------------------------------------------------------------------

function mockResponse() {
  return {
    statusCode: null, body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

// Run fn with BLINDMERGE_APP_PRIVATE_KEY set to value (removed
// when value is undefined), restoring the real environment
// afterwards. The handlers read process.env directly, exactly
// as the platform runs them; the malformed-key path throws
// before any network call, so these tests need no fake fetch.
async function withAppKeyEnv(value, fn) {
  const saved = process.env.BLINDMERGE_APP_PRIVATE_KEY;
  try {
    if (value === undefined) delete process.env.BLINDMERGE_APP_PRIVATE_KEY;
    else process.env.BLINDMERGE_APP_PRIVATE_KEY = value;
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.BLINDMERGE_APP_PRIVATE_KEY;
    else process.env.BLINDMERGE_APP_PRIVATE_KEY = saved;
  }
}

test("api handlers return the plain-language reason as JSON when the app key is malformed", async () => {
  await withAppKeyEnv("pasted text, not a PEM key", async () => {
    const connectRes = mockResponse();
    await connectHandler({ method: "POST" }, connectRes);
    assert.equal(connectRes.statusCode, 502);
    assert.equal(connectRes.body.connected, false);
    assert.match(connectRes.body.reason, /could not sign the app token request/);
    assert.ok(!connectRes.body.reason.includes("pasted text"),
      "the reason must never carry key material");

    const startRes = mockResponse();
    await scanHandler({ method: "POST", body: {} }, startRes);
    assert.equal(startRes.statusCode, 502);
    assert.equal(startRes.body.started, false);
    assert.match(startRes.body.reason, /could not sign the app token request/);

    const statusRes = mockResponse();
    await scanHandler(
      { method: "GET", query: { repo: DEMONSTRATION_REPO, sha: SHA } }, statusRes);
    assert.equal(statusRes.statusCode, 502);
    assert.equal(statusRes.body.state, "unknown");
    assert.match(statusRes.body.reason, /could not sign the app token request/);

    const wallRes = mockResponse();
    await wallHandler(
      { method: "GET", query: { repo: DEMONSTRATION_REPO, sha: SHA } }, wallRes);
    assert.equal(wallRes.statusCode, 502);
    assert.equal(wallRes.body.found, false);
    assert.match(wallRes.body.reason, /could not sign the app token request/);
  });
});

test("api wall with a repo and no sha returns the plain-language reason as JSON when the app key is malformed", async () => {
  await withAppKeyEnv("pasted text, not a PEM key", async () => {
    const res = mockResponse();
    await wallHandler(
      { method: "GET", query: { repo: DEMONSTRATION_REPO } }, res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.found, false);
    assert.match(res.body.reason, /could not sign the app token request/);
  });
});

test("api connect still fails cleanly, not with a throw, when the app key is missing", async () => {
  await withAppKeyEnv(undefined, async () => {
    const res = mockResponse();
    await connectHandler({ method: "POST" }, res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.connected, false);
    assert.match(res.body.reason, /not configured/);
  });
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

test("heldWallForRepo offers the wall held for a repo at its current commit", async () => {
  const record = resultsRecord(sampleScan, "2026-12-02T00:00:00.000Z");
  const fetchImpl = fakeGitHub({ heldRecord: record });
  const held = await heldWallForRepo(
    { repo: DEMONSTRATION_REPO }, { token: "t", fetchImpl });
  assert.equal(held.found, true);
  assert.equal(held.repo, DEMONSTRATION_REPO);
  assert.equal(held.sha, SHA);
  assert.equal(held.scanId, scanIdFor(DEMONSTRATION_REPO, SHA));
  assert.equal(held.completedAt, "2026-12-02T00:00:00.000Z");
  assert.ok(!fetchImpl.calls.some((c) => c.method === "POST"),
    "the picker lookup must never dispatch a scan");
});

test("heldWallForRepo reports no held wall when none is held for the current commit", async () => {
  const fetchImpl = fakeGitHub();
  const held = await heldWallForRepo(
    { repo: DEMONSTRATION_REPO }, { token: "t", fetchImpl });
  assert.equal(held.found, false);
  assert.equal(held.sha, SHA);
  assert.match(held.reason, /No scan results are held for this repo at this commit yet/);
});

test("heldWallForRepo refuses a repo outside the connection before reading it", async () => {
  const fetchImpl = fakeGitHub();
  const held = await heldWallForRepo(
    { repo: "someone/else" }, { token: "t", fetchImpl });
  assert.equal(held.found, false);
  assert.match(held.reason, /not one of the repos BlindMerge is installed on/);
  assert.equal(fetchImpl.calls.length, 0);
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
  // The record carries its counts-only metrics and the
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
  // The Blackout headline splits the same wording across two lines.
  assert.ok(html.includes("Your AI wrote it."));
  assert.ok(html.includes("Did anyone check it?"));
  assert.ok(!html.includes('<div class="kicker">BlindMerge</div>'));
  assert.ok(html.includes("Run your first scan"));
  assert.ok(html.includes("Repeat scans and every PR check stay free too, with no limit on the number of scans"),
    "the hero smallprint must state what stays free after the first scan");
  assert.ok(!html.includes("Run your first scan: free, no signup"));
  assert.ok(!html.includes("Pricing"));
  assert.ok(!/notify me/i.test(html));
  assert.ok(!/unlimited/i.test(html));
  assert.ok(!html.includes('type="email"'));
});

test("relaunch copy fixes: one repo at a time, and scan scope stated honestly", () => {
  const index = readFileSync(join(repoRoot, "index.html"), "utf8");
  const how = readFileSync(join(repoRoot, "how.html"), "utf8");
  const changelog = readFileSync(join(repoRoot, "changelog.html"), "utf8");
  // The hero smallprint must not read as a one-repo limit: a visitor can
  // connect one repo at a time, and can come back with another.
  assert.ok(index.includes("One connected repo at a time, read-only."),
    "the hero smallprint must say one connected repo at a time");
  assert.ok(!index.includes("One connected repo, read-only."),
    "the hero smallprint must not drop the at-a-time qualifier");
  // Step 01 on both pages that carry it says "a repo", not "one repo".
  for (const [page, html] of [["index.html", index], ["how.html", how]]) {
    assert.ok(html.includes("Connect a repo with GitHub."),
      `${page} step 01 must say Connect a repo with GitHub`);
    assert.ok(!html.includes("Connect one repo with GitHub."),
      `${page} step 01 must not say Connect one repo with GitHub`);
  }
  // The hunt is across the code a scan actually covers, which the same page
  // bounds at 1,000 files and 200 functions; it is not the whole repo.
  assert.ok(index.includes("across the code it scans"),
    "the why section must scope the hunt to the code a scan covers");
  assert.ok(!index.includes("across the whole repo"),
    "the why section must not claim the whole repo");
  // The TypeScript item in What is next carries its reason, like its
  // neighbouring items carry theirs.
  assert.ok(changelog.includes("The engine moving from JavaScript to TypeScript, so the codebase stays easier to scale and maintain as the tool grows and more languages are added."),
    "the changelog TypeScript item must state why the move is planned");
});

test("landing page labels the example wall and backs the problem with sourced figures", () => {
  const html = readFileSync(join(repoRoot, "index.html"), "utf8");
  assert.ok(html.includes('<h2 class="wall-title">Example wall</h2>'));
  assert.ok(html.includes("calculateTaxedTotal(items, taxRate)"));
  assert.ok(!html.includes("calculateTotal(items, taxRate)"),
    "the landing example must not reuse the demo's calculateTotal name for a different function");
  assert.ok(html.includes('<a class="text-link" href="/demo">See it run first</a>'),
    "the hero must carry a quiet secondary demo link beside the main call to action");
  assert.ok(html.includes("tested against <b data-count-up>15</b> inputs"));
  for (const line of [
    "The problem is not writing code. It is checking it.",
    "BlindMerge exists to check AI-written code by running it against real inputs",
    "66%",
    "almost right, but not quite",
    "Stack Overflow Developer Survey 2025, 49,000 developers",
    "45%",
    "debugging AI-generated code is more time-consuming",
    "Stack Overflow Developer Survey 2025",
    "42%",
    "of committed code is now AI-generated or AI-assisted",
    "96%",
    "do not fully trust AI-generated code to be functionally corr" + "ect",
    "Sonar State of Code 2026, 1,100+ developers",
  ]) {
    assert.ok(html.includes(line), `index.html is missing: ${line}`);
  }
  // The statistic wordings match their named sources exactly: the
  // 45% source makes no comparison with writing the code yourself,
  // the 42% figure covers assisted code as well as generated code,
  // and the 96% figure is about trust in functional correctness.
  assert.ok(!html.includes("takes longer than writing it themselves"),
    "index.html must not add a comparison the Stack Overflow source does not make");
  // The pull request example row carries the demonstration counts,
  // so it is labelled as example data like the example wall is.
  assert.ok(html.includes("Example data, from the shipped demonstration · edited in place on every push"),
    "the pull request example row must be labelled as example data");
  // The 11.4 hours stat named no publisher in the project
  // records, so the card is removed rather than dressed up
  // with an invented source.
  assert.ok(!html.includes("11.4"), "index.html must not carry the unsourced 11.4 hours stat");
  assert.ok(!html.includes("2,847"), "index.html must not carry the unsourced survey size");
  assert.ok(html.includes("How we test BlindMerge itself:"));
  assert.ok(html.includes('<a href="/benchmark">the benchmark and the method</a>'));
});

test("benchmark page publishes the measured results and the footer links to it", () => {
  const html = readFileSync(join(repoRoot, "benchmark.html"), "utf8");
  for (const line of [
    "How we test BlindMerge itself",
    "100.00%",
    "32 of 32 claims matched",
    "96.97%",
    "32 of 33 entries found",
    "97.30% (36 of 37)",
    "80.00% (4 of 5)",
    "95.24% (40 of 42)",
    "addOneMonth",
    "NO VERDICT is never reported as a pass",
  ]) {
    assert.ok(html.includes(line), `benchmark.html is missing: ${line}`);
  }
  assert.ok(!html.includes("prov" + "en"), "benchmark.html must not claim proof");
  for (const page of ["index.html", "scan.html", "how.html", "faq.html", "wall.html", "scan-wall.html", "demo.html", "benchmark.html"]) {
    const pageHtml = readFileSync(join(repoRoot, page), "utf8");
    assert.ok(pageHtml.includes("<h4>Proof</h4>"), `${page} is missing the Proof footer group`);
    assert.ok(pageHtml.includes('<a href="/benchmark">Benchmark</a>'), `${page} is missing the footer Benchmark link`);
    assert.ok(pageHtml.includes('<a href="/demo">Demo</a>'), `${page} is missing the footer Demo link`);
  }
});

test("Blackout pages share the design system, favicon and site navigation", () => {
  for (const page of ["index.html", "scan.html", "how.html", "faq.html", "wall.html", "scan-wall.html", "demo.html", "benchmark.html", "compare.html", "changelog.html"]) {
    const html = readFileSync(join(repoRoot, page), "utf8");
    assert.ok(html.includes('href="/assets/blackout.css"'), `${page} is missing the Blackout stylesheet`);
    assert.ok(html.includes('<link rel="icon" type="image/x-icon" href="/assets/favicon.ico" />'), `${page} is missing the ICO favicon`);
    assert.ok(html.includes('<link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png" />'), `${page} is missing the 32px favicon`);
    assert.ok(html.includes('<link rel="icon" type="image/png" sizes="16x16" href="/assets/favicon-16.png" />'), `${page} is missing the 16px favicon`);
    assert.ok(html.includes('class="brand-mark" src="/assets/blindmerge-eye-transparent-web-256.png"'), `${page} is missing the eye brand mark`);
    assert.ok(!html.includes("blindmerge-mark"), `${page} still uses the retired tile mark`);
    assert.ok(!html.includes("Verify Lab"), `${page} still mentions Verify Lab`);
    assert.ok(!html.includes("Diff Proof"), `${page} still mentions Diff Proof`);
    assert.ok(html.includes('href="/how"'), `${page} is missing the How it works link`);
    assert.ok(html.includes('href="/faq"'), `${page} is missing the FAQ link`);
    assert.ok(html.includes('href="/demo"'), `${page} is missing the footer Demo link`);
    assert.ok(html.includes("<h4>Proof</h4>"), `${page} is missing the footer Proof group`);
    assert.ok(html.includes('href="/compare"'), `${page} is missing the footer Compare link`);
    assert.ok(html.includes('href="/changelog"'), `${page} is missing the footer Changelog link`);
    assert.ok(html.includes("https://github.com/lj8-labs/BlindMerge"), `${page} is missing the GitHub link`);
    if (page !== "faq.html" && page !== "scan.html") {
      assert.ok(html.includes('<script src="/assets/motion.js"></script>'), `${page} is missing the motion script`);
    }
    assert.ok(!html.includes('href="https://github.com/lj8-labs"'), `${page} still links to the GitHub org`);
    assert.ok(!html.includes('href="https://github.com/lj8-labs/BlindMerge/pulls"'), `${page} still links to the pull requests list`);
  }
  // The FAQ and scan pages carry no scroll-appear animation: their content
  // is simply present, so neither loads the motion script.
  for (const page of ["faq.html", "scan.html"]) {
    const html = readFileSync(join(repoRoot, page), "utf8");
    assert.ok(!html.includes('<script src="/assets/motion.js"></script>'), `${page} must not load the motion script`);
  }
  for (const asset of ["assets/favicon.ico", "assets/favicon-32.png", "assets/favicon-16.png", "assets/blindmerge-eye-transparent-web-256.png", "assets/blindmerge-eye-256.png"]) {
    assert.ok(existsSync(join(repoRoot, asset)), `${asset} is missing`);
  }
  const css = readFileSync(join(repoRoot, "assets/blackout.css"), "utf8");
  assert.ok(css.includes(".brand-mark"));
  assert.ok(css.includes("@keyframes gentle-rise"));
  assert.ok(css.includes("@keyframes reveal-rise"));
  assert.ok(css.includes("html.motion .reveal"));
  assert.ok(css.includes("inset 0 0 18px rgba(255, 75, 62, .07)"));
  assert.ok(css.includes("prefers-reduced-motion: reduce"));
  const motion = readFileSync(join(repoRoot, "assets/motion.js"), "utf8");
  assert.ok(motion.includes("IntersectionObserver"));
  assert.ok(motion.includes('classList.add("motion")'));
  assert.ok(motion.includes("[data-count-up]"));
  assert.ok(motion.includes("prefers-reduced-motion: reduce"));
});

test("every page carries share preview tags pointing at the share image", () => {
  for (const page of ["index.html", "scan.html", "how.html", "faq.html", "wall.html", "scan-wall.html", "demo.html", "benchmark.html", "compare.html", "changelog.html"]) {
    const html = readFileSync(join(repoRoot, page), "utf8");
    const title = html.match(/<title>([^<]+)<\/title>/)[1];
    assert.ok(html.includes('<meta name="description" content="'), `${page} is missing a meta description`);
    assert.ok(html.includes('<meta property="og:type" content="website" />'), `${page} is missing og:type`);
    assert.ok(html.includes('<meta property="og:site_name" content="BlindMerge" />'), `${page} is missing og:site_name`);
    assert.ok(html.includes(`<meta property="og:title" content="${title}" />`), `${page} og:title does not match its title`);
    assert.ok(html.includes('<meta property="og:description" content="'), `${page} is missing og:description`);
    assert.ok(html.includes('<meta property="og:image" content="/assets/share-image.png" />'), `${page} is missing og:image`);
    assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image" />'), `${page} is missing the twitter card type`);
    assert.ok(html.includes(`<meta name="twitter:title" content="${title}" />`), `${page} twitter:title does not match its title`);
    assert.ok(html.includes('<meta name="twitter:description" content="'), `${page} is missing twitter:description`);
    assert.ok(html.includes('<meta name="twitter:image" content="/assets/share-image.png" />'), `${page} is missing twitter:image`);
    const head = html.slice(0, html.indexOf("</head>"));
    assert.ok(!head.includes("—"), `${page} share copy must not use em dashes`);
  }
  assert.ok(existsSync(join(repoRoot, "assets/share-image.png")), "the share image is missing");
});

test("landing page carries the ASCII eye backdrop and no other page does", () => {
  const html = readFileSync(join(repoRoot, "index.html"), "utf8");
  assert.ok(html.includes('<div class="eye-backdrop" aria-hidden="true"><canvas id="eyeBackdrop"></canvas></div>'));
  assert.ok(html.includes('<script src="/assets/eye.js"></script>'));
  assert.ok(html.includes("An extra pair of eyes, the kind that runs the code."));
  // Open text blocks are registered as quiet zones for the renderer, and
  // the big numbers sit on the stats plate. (The hero's registrations
  // are skipped by the renderer; the band's tint protects hero text.
  // See the renderer pins below.)
  assert.ok(html.includes("<h1 data-quiet>"));
  assert.ok(html.includes('class="wall-head" data-quiet'));
  assert.ok(html.includes('<div class="statsband">'));
  // The hero is ONE tinted band that spans the full width of the
  // page: the tint lives on the hero section itself, not on a boxed
  // panel inside the content column. No other open text block
  // carries a plate: the per-block tint plates from PR #32 are gone,
  // in the markup and in the stylesheet. The reveal band's line is
  // not tinted either; that band stays the eye's showcase.
  assert.ok(html.includes('<section class="hero">'));
  assert.ok(!html.includes("hero-panel"),
    "the hero must not go back to a boxed panel inside the content column");
  assert.ok(!html.includes("tint-box"),
    "no per-block tint plate classes may remain in the landing markup");
  assert.ok(html.includes('class="free-list" data-quiet'));
  // The eye line lives in the open reveal band between the hero and the
  // wall: one stretch of page where nothing covers the backdrop, so the
  // whole eye shows there. It no longer sits in the hero.
  const heroAt = html.indexOf('<section class="hero">');
  const revealAt = html.indexOf('<section class="eye-reveal">');
  const wallAt = html.indexOf('<section class="wall-zone">');
  assert.ok(heroAt > -1 && revealAt > heroAt && wallAt > revealAt,
    "the reveal band must sit between the hero and the wall");
  assert.ok(html.slice(revealAt, wallAt).includes("An extra pair of eyes, the kind that runs the code."),
    "the eye line must be inside the reveal band");
  assert.ok(!html.slice(heroAt, revealAt).includes("eye-line"),
    "the eye line must not stay in the hero");
  for (const page of ["scan.html", "how.html", "faq.html", "wall.html", "scan-wall.html", "demo.html", "compare.html", "changelog.html"]) {
    const other = readFileSync(join(repoRoot, page), "utf8");
    assert.ok(!other.includes("eyeBackdrop"), `${page} must not carry the eye backdrop`);
    assert.ok(!other.includes("/assets/eye.js"), `${page} must not load the eye script`);
    assert.ok(!other.includes("data-quiet"), `${page} must not register eye quiet zones`);
  }
  const css = readFileSync(join(repoRoot, "assets/blackout.css"), "utf8");
  assert.ok(css.includes(".eye-backdrop{position:fixed"));
  assert.ok(css.includes(".eye-backdrop ~ main"));
  assert.ok(css.includes(".statsband{"));
  assert.ok(css.includes("rgba(9,9,11,.86)"));
  assert.ok(css.includes(".eye-reveal{min-height:100vh"));
  // The reveal band's line sits in the upper part of the band, not
  // across its middle: the band is where the whole eye shows, and a
  // centred line would sit over the iris. The band stays a full
  // viewport tall and the line keeps its size and styling.
  assert.ok(css.includes("align-items:flex-start;justify-content:center;padding:10vh 24px 0"),
    "the eye line must sit in the upper part of the reveal band, clear of the eye");
  // The hero band: one uniform tint on the hero section itself,
  // running the full width of the page, with its border as the top
  // and bottom edges of the band. The tint is strong, the same value
  // the stats plate uses: the eye's brightness varies across the
  // band, and only a strong tint composites to one consistent colour
  // with the eye left as a faint ghost. The boxed panel and the
  // per-block tint plates must not come back, and neither must the
  // weaker tint that let the band read patchy.
  assert.ok(css.includes(".hero{"));
  assert.ok(css.includes("background:rgba(9,9,11,.86)"));
  assert.ok(!css.includes("background:rgba(9,9,11,.55)"),
    "the weak hero tint that read inconsistent must not come back");
  assert.ok(css.includes("border-top:1px solid rgba(63,63,70,.6)"));
  assert.ok(css.includes("border-bottom:1px solid rgba(63,63,70,.6)"));
  assert.ok(!css.includes(".hero-panel"),
    "the boxed hero panel rules must not remain in the stylesheet");
  assert.ok(!css.includes(".tint-box"),
    "the per-block tint plate rules must not remain in the stylesheet");
  const eye = readFileSync(join(repoRoot, "assets/eye.js"), "utf8");
  assert.ok(eye.includes('document.querySelectorAll("[data-quiet]")'));
  // Hero text registers no quiet zone: the band's tint is the
  // readability protection there, and a faded patch behind the hero
  // text would break the band's one consistent colour. The renderer
  // skips quiet elements inside the hero; quiet zones everywhere
  // else on the page are unchanged.
  assert.ok(eye.includes('if (els[i].closest(".hero")) continue;'),
    "the renderer must skip quiet zones inside the hero band");
  assert.ok(eye.includes("dimTarget"));
  // The dim waits for the reveal band, and the display height is capped
  // so the whole eye fits the viewport.
  assert.ok(eye.includes("bandBottom"));
  assert.ok(eye.includes("dimStart"));
  assert.ok(eye.includes("* 0.92"));
  // On desktop the display width is also capped by the room below
  // the hero band, so the whole eye fits the first screen at the top
  // of the page as well: the shift parks it under the band, and the
  // cap reserves the same gap at the bottom of the screen.
  assert.ok(eye.includes("widthForRoom"));
  assert.ok(eye.includes("/ 0.46"));
  // On narrow screens the canvas also eases to a fitted width while the
  // band is centred, so the whole eye fits the width there too.
  assert.ok(eye.includes("fitTargetNow"));
  assert.ok(eye.includes("fitW"));
  // At the top of the page the eye shifts down so the whole eye sits
  // below the hero band's bottom edge instead of the band cutting the
  // eye in half. The shift is tied to the reveal band's position: it
  // falls in direct proportion to the scroll, reaches nothing exactly
  // when the band centres, and stays at nothing after that. The frame
  // loop applies the target in full each frame, with no easing step
  // and no lag, and the shift never switches off just because the
  // page has scrolled. It is measured from the hero's bottom edge and
  // the band's centre, it is sized from the eye's full half-height
  // (0.46, the outline height), and it rides in the canvas transform
  // the stylesheet centres the canvas with.
  assert.ok(eye.includes("heroBottom"));
  assert.ok(eye.includes("shiftTargetNow"));
  assert.ok(eye.includes("shiftMaxPx"));
  assert.ok(eye.includes("return clamp(1 - window.scrollY / centreAt, 0, 1);"),
    "the shift must fall in direct proportion to the scroll toward the band centre");
  assert.ok(eye.includes("this.shift = this.shiftTargetNow();"),
    "the frame loop must apply the shift target in full, not ease toward it");
  assert.ok(!eye.includes("this.shift += (this.shiftTargetNow()"),
    "the eased shift step must not come back");
  assert.ok(!eye.includes("window.scrollY > 0 ? 0 : 1"),
    "the shift must not switch off the moment the page scrolls");
  assert.ok(!eye.includes("1 - t * t * (3 - 2 * t)"),
    "the shift must fall linearly with the scroll, not on a smoothstep curve");
  assert.ok(eye.includes("0.46 / (2 * this.yRange)"),
    "the shift must be sized from the whole eye's half-height, not the iris radius");
  assert.ok(eye.includes("applyShift"));
  assert.ok(eye.includes("calc(-50% + "));
  // The quiet-zone feather scales with the canvas height, so the band
  // line's quiet zone cannot blanket the whole fitted eye on a phone.
  assert.ok(eye.includes("this.feather"));
  // Mobile stability: on small screens the eye's geometry is worked
  // out from the viewport height frozen at setup, not the live
  // height, and a resize that changes only the height (mobile browser
  // chrome showing and hiding as the visitor scrolls) must not
  // restart the eye. A restart mid-scroll rebuilt the grid with fresh
  // random noise, reset the reveal fit and recomputed the shift
  // against the new height, which is the jumping, resizing and
  // flickering seen on phones. Wide screens keep the live height and
  // the restart on any resize, exactly as before.
  assert.ok(eye.includes("prototype.vh"),
    "the eye geometry must read its height through the vh helper");
  assert.ok(eye.includes("this.refH = window.innerHeight || 800;"),
    "setup must freeze the reference height it measures");
  assert.ok(eye.includes("this.compact && this.refH"),
    "the frozen height must apply on small screens only");
  assert.ok(eye.includes("if (eye.compact && w === lastW) { markDirty(); return; }"),
    "a height-only resize on a small screen must not restart the eye");
  // Reduced motion means one still frame: the script checks the setting,
  // and its reduced path paints once without starting the animation loop.
  assert.ok(eye.includes('window.matchMedia("(prefers-reduced-motion: reduce)")'));
  assert.ok(eye.includes("One still frame: fixed gaze, no following, no blinking."));
  assert.ok(eye.includes("visibilitychange"));
});

test("demo code block carries a sideways-scroll hint and the wall pages open on an explained empty state", () => {
  const demo = readFileSync(join(repoRoot, "demo.html"), "utf8");
  // The code block sits in a wrapper carrying both edge fades, and
  // the script drives them from the block's own scroll measurements,
  // so the hint exists only while the block actually overflows.
  assert.ok(demo.includes('<div class="code-scroll" id="code-scroll">'));
  assert.ok(demo.includes('<div class="code-fade code-fade-l" aria-hidden="true"></div>'));
  assert.ok(demo.includes('<div class="code-fade code-fade-r" aria-hidden="true"></div>'));
  assert.ok(demo.includes("codeBlock.scrollWidth - codeBlock.clientWidth"));
  assert.ok(demo.includes('classList.toggle("can-scroll-right"'));
  assert.ok(demo.includes('classList.toggle("can-scroll-left"'));
  const css = readFileSync(join(repoRoot, "assets/blackout.css"), "utf8");
  assert.ok(css.includes(".code-scroll { position: relative; }"));
  assert.ok(css.includes(".code-scroll.can-scroll-right .code-fade-r { opacity: 1; }"));
  assert.ok(css.includes(".code-scroll.can-scroll-left .code-fade-l { opacity: 1; }"));
  assert.ok(css.includes(".wall-empty"));
  // Both wall pages open on the placeholder (and return to it on
  // reset) instead of an unexplained blank area, in their own words.
  const wall = readFileSync(join(repoRoot, "wall.html"), "utf8");
  assert.ok(wall.includes("Nothing here yet."));
  assert.ok(wall.includes("one tile for each input the runner checked"));
  assert.ok(wall.includes("showEmptyState()"));
  assert.ok(wall.includes("Not run yet."));
  const scanWall = readFileSync(join(repoRoot, "scan-wall.html"), "utf8");
  assert.ok(scanWall.includes("Nothing here yet."));
  assert.ok(scanWall.includes("one section for each function"));
  assert.ok(scanWall.includes("showEmptyState()"));
});

test("FAQ page carries the approved questions and the privacy sentence", () => {
  const html = readFileSync(join(repoRoot, "faq.html"), "utf8");
  for (const line of [
    "What does BlindMerge actually test?",
    "Does a wall where everything held mean my code handles every input?",
    "What kind of code can it scan?",
    "What do I do when a tile flips red?",
    "What happens with a big repo?",
    "Why not just ask the AI to check its own code?",
    "Is my code written back to, or changed in any way?",
  ]) {
    assert.ok(html.includes(line), `faq.html is missing: ${line}`);
  }
  assert.ok(html.includes(PRIVACY_SENTENCE_A));
  assert.ok(html.includes("TypeScript files are listed as skipped in this version."));
  assert.ok(html.includes("Results are held as a GitHub Actions artefact for 90 days."));
  assert.ok(html.includes("a held wall can be reopened from the same connection by anyone with the link for that repo and commit"));
  assert.ok(html.includes("Disconnecting clears the connection on this device only."));
  assert.ok(html.includes("What if I think a result is wrong?"));
  assert.ok(html.includes("report it through the repo's GitHub issues"));
  assert.ok(html.includes('<a href="https://github.com/lj8-labs/BlindMerge/issues">open an issue on GitHub</a>'));
});

test("changelog page lists version releases only, with 0.1.0 as the first public release", () => {
  const html = readFileSync(join(repoRoot, "changelog.html"), "utf8");
  assert.ok(html.includes("What is next"));
  assert.ok(html.includes("direction, not a schedule"));
  assert.ok(html.includes("Version 1.0.0 is reserved"));
  assert.ok(html.includes("0.1.0: the first public release"));
  assert.ok(html.includes("6 December 2026"));
  assert.ok(!html.includes("5 December 2026"));
  // Exactly one release entry at launch: a single version heading, and no
  // per-PR entries of the kind the page carried before the rewrite.
  const versionHeadings = html.match(/<h3>\d+\.\d+\.\d+/g) || [];
  assert.equal(versionHeadings.length, 1);
  assert.ok(
    !html.includes("github.com/lj8-labs/BlindMerge/pull/"),
    "changelog.html must not trace entries to individual PRs",
  );
  assert.ok(html.includes("Run your first scan"));
});

test("compare page concedes where the alternatives win and states BlindMerge's limits", () => {
  const html = readFileSync(join(repoRoot, "compare.html"), "utf8");
  for (const line of [
    "Three ways to check AI-written code",
    "Reading it yourself",
    "Asking an AI chatbot",
    "Only a reader can say this solves the wrong problem",
    "It shares the blind spots of the AI that wrote the code",
    "BlindMerge cannot judge intent, design or naming",
    "tested against N inputs, X of Y assumptions held",
    "It says nothing about inputs that were not run",
    "Run your first scan",
  ]) {
    assert.ok(html.includes(line), `compare.html is missing: ${line}`);
  }
  assert.ok(html.includes("Careful reading does not scale to every function an AI can write in an afternoon."));
  assert.ok(!html.includes("11.4"), "compare.html must not carry the unsourced 11.4 hours stat");
  assert.ok(!html.includes("2,847"), "compare.html must not carry the unsourced survey size");
  assert.ok(html.includes('The rest of the evidence so far: <a href="/benchmark">the benchmark and the method</a>.'),
    "the compare proof line must point readers to /benchmark");
  const how = readFileSync(join(repoRoot, "how.html"), "utf8");
  assert.ok(
    how.includes("How this compares to reading the code yourself or asking a chatbot"),
    "how.html is missing the closing line linking to /compare",
  );
});

test("scan page carries the install, queued and disconnect wording", () => {
  const html = readFileSync(join(repoRoot, "scan.html"), "utf8");
  for (const line of [
    "Connect a repo",
    "Install BlindMerge on GitHub",
    "https://github.com/apps/blindmerge/installations/new",
    "GitHub asks which repos the app can see",
    "After installing, GitHub sends you back here and your repos are listed for you.",
    "TypeScript files are listed as skipped in this version.",
    "Choose a repo to scan",
    "Scan this repo",
    "Your first scan is free and needs no signup.",
    "After the first scan, repeat scans and ongoing PR checks on the repos BlindMerge is installed on stay free too.",
    "Your scan is queued. It will start automatically. You don't need to stay on this page.",
    "Read-only. Nothing in your repo is being changed. You can leave this page. The scan keeps running and the wall will be here when you come back.",
    "Disconnecting forgets this connection on this device",
    "BlindMerge stays installed on GitHub until you remove it there",
    "Keep connected",
    "Scan again",
    "Scanning again… The wall below is the previous scan until the new one finishes.",
  ]) {
    assert.ok(html.includes(line), `scan.html is missing: ${line}`);
  }
  assert.ok(!html.includes("One repo is connected at a time"),
    "the old single-repo copy must not survive the install flow");
  // Installing the app is the one path into a scan: there is no
  // second button alongside it (Lewie's live-site review,
  // card 135). Installing takes the visitor to the installation,
  // which is what the removed button duplicated.
  assert.ok(!html.includes("Connect with GitHub"),
    "scan.html must not carry a second connect button beside the install link");
  assert.ok(!html.includes('id="connect-btn"'),
    "scan.html must not carry the removed connect button");
  // A connected visitor must land straight on the connected
  // screen: the page decides the returning state before it can
  // paint, holding a loading view up instead of flashing the
  // not-connected screen while the connection is checked.
  assert.ok(html.includes('id="loading-view"'),
    "scan.html must carry the loading view shown to a returning visitor");
  assert.ok(html.includes("bm-returning"),
    "scan.html must mark a returning visitor before the connect view can paint");
  assert.ok(html.includes("html.bm-returning #connect-view { display: none; }"),
    "a returning visitor must not see the not-connected screen");
  assert.ok(html.includes('localStorage.getItem("blindmerge.installationId")'),
    "the returning check must read the installation remembered on this device");
});

test("the workflow publishes the held wall under the derived artefact name", () => {
  // The workflow lives at .github/workflows/blindmerge-scan.yml — it was
  // staged at the repo root until the app identity held the Workflows
  // permission needed to push it there.
  const yml = readFileSync(join(repoRoot, ".github/workflows/blindmerge-scan.yml"), "utf8");
  assert.ok(yml.includes("workflow_dispatch"));
  assert.ok(yml.includes("name: blindmerge-${{ inputs.scan_id }}"));
  assert.ok(yml.includes("retention-days: 90"));
  assert.ok(yml.includes("tools/run-hosted-scan.js"));
  // The single-repo guard is gone; the fetch job runs
  // the installed-repo check with the app identity instead.
  assert.ok(!yml.includes("outside the v1 scope"));
  assert.ok(yml.includes("installation_id"));
  assert.ok(yml.includes("tools/fetch-target-snapshot.js"));
  assert.ok(yml.includes("secrets.BLINDMERGE_APP_PRIVATE_KEY"));
  const config = JSON.parse(readFileSync(join(repoRoot, "vercel.json"), "utf8"));
  assert.equal(config.cleanUrls, true);
});

test("scan page bounds the wait for a scan at the scan job's own limit", () => {
  const html = readFileSync(join(repoRoot, "scan.html"), "utf8");
  assert.ok(html.includes("var POLL_WINDOW_MS = 15 * 60 * 1000;"),
    "the polling window must be the execute job's 15 minutes");
  assert.ok(html.includes("Date.now() - state.startedAt >= POLL_WINDOW_MS"),
    "polling must stop at the window bound");
  assert.ok(html.includes("This scan is taking longer than expected"),
    "the wait must end in an honest state, not an endless timer");
  assert.ok(html.includes("the wall will be held at the same link"),
    "the end state must say a finished wall is held at the same link");
  const yml = readFileSync(join(repoRoot, ".github/workflows/blindmerge-scan.yml"), "utf8");
  assert.ok(yml.includes("timeout-minutes: 15"),
    "the workflow's execute job must carry the timeout the window matches");
});

test("scan page timer counts up every second, separate from polling", () => {
  const html = readFileSync(join(repoRoot, "scan.html"), "utf8");
  assert.ok(html.includes("state.timer = setInterval(function () { tick(); }, 1000);"),
    "the elapsed clock must tick every second on its own interval");
  assert.ok(html.includes("state.pollTimer = setInterval(function () { poll(); }, 5000);"),
    "polling must stay on its own five second interval");
  assert.ok(!html.includes("setInterval(function () { tick(); poll(); }, 5000)"),
    "the clock must not be tied to the poll interval, which made it jump");
  assert.ok(html.includes("Math.floor((Date.now() - state.startedAt) / 1000)"),
    "the clock must be computed from the scan start time");
  assert.ok(html.includes("function stopTimers()"),
    "both intervals must be cleared together when a scan ends");
});

test("host config carries the basic security headers and no content security policy", () => {
  const config = JSON.parse(readFileSync(join(repoRoot, "vercel.json"), "utf8"));
  const all = (config.headers ?? []).flatMap((rule) => rule.headers ?? []);
  const byKey = new Map(all.map((h) => [h.key.toLowerCase(), h.value]));
  assert.equal(byKey.get("x-content-type-options"), "nosniff");
  assert.ok(byKey.get("referrer-policy"), "a referrer policy must be set");
  assert.equal(byKey.get("x-frame-options"), "DENY");
  assert.ok(!byKey.has("content-security-policy"), "no CSP in this change");
});

test("the deploy ignore list excludes tests and tools, and keeps what the site loads", () => {
  const lines = readFileSync(join(repoRoot, ".vercelignore"), "utf8")
    .split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  for (const excluded of ["/test", "/tools", "/src/README.md", "/src/pr", "/src/wall/actions.js"]) {
    assert.ok(lines.includes(excluded), `.vercelignore is missing: ${excluded}`);
  }
  // The pages import src/wall modules and fetch its sample
  // data; the api functions import src/hosted, src/connect
  // and, through them, the engine modules under src/. None of
  // those may be excluded or the live site breaks. src/guard
  // is kept for the same reason: src/scan/scan.js imports the
  // guard suggester, and excluding it once took every api
  // function down with it.
  for (const kept of ["/src/wall", "/src/wall/scan-wall.js", "/src/hosted", "/src/connect", "/src/scan", "/src/runner", "/src/runner/worker.js", "/src/guard", "/src/guard/suggest.js"]) {
    assert.ok(!lines.includes(kept), `.vercelignore must not exclude: ${kept}`);
  }
});

// ---------------------------------------------------------------------------
// Visitors scan their own repos
// ---------------------------------------------------------------------------

// Fake GitHub for the visitor flow: the token exchange mints a
// token named for the installation it was minted for, the
// installation repository list answers per the token presented,
// repo reads work for any named repo, the artefact store holds
// an optional visitor record, and dispatches are recorded with
// the token they carried.
function fakeGitHubVisitor({ heldRecord = null, heldRepo = "octo/widgets" } = {}) {
  const calls = [];
  const exchanges = [];
  const heldScanId = scanIdFor(heldRepo, SHA);
  const zip = heldRecord
    ? buildZip([{ name: "scan-results.json", data: JSON.stringify(heldRecord), method: 8 }])
    : null;
  const impl = async (url, options = {}) => {
    const method = options.method ?? "GET";
    const authorization = options.headers?.Authorization ?? null;
    calls.push({
      url, method, authorization,
      body: options.body ? JSON.parse(options.body) : null,
    });
    const ok = (json, status = 200) => ({ ok: true, status, json: async () => json });
    const exchange = url.match(/\/app\/installations\/(\d+)\/access_tokens$/);
    if (method === "POST" && exchange) {
      exchanges.push(exchange[1]);
      return ok({ token: `token-for-${exchange[1]}`, expires_at: "2026-12-06T02:00:00Z" }, 201);
    }
    if (method === "POST" && url.includes("/actions/workflows/")) return ok({}, 204);
    if (url.includes("/installation/repositories")) {
      if (authorization === "Bearer token-for-4242") {
        return ok({
          total_count: 2,
          repositories: [
            { full_name: "octo/widgets", private: true, default_branch: "main" },
            { full_name: "octo/other", private: false, default_branch: "main" },
          ],
        });
      }
      if (authorization === "Bearer token-for-189016655") {
        return ok({
          total_count: 1,
          repositories: [
            { full_name: DEMONSTRATION_REPO, private: true, default_branch: "main" },
          ],
        });
      }
      return { ok: false, status: 401, json: async () => ({}) };
    }
    if (url.includes("/actions/artifacts/") && url.endsWith("/zip")) {
      return {
        ok: true, status: 200,
        arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength),
      };
    }
    if (url.includes("/actions/artifacts")) {
      return ok({
        artifacts: heldRecord
          ? [{ id: 9, name: artefactNameFor(heldScanId), expired: false }]
          : [],
      });
    }
    if (/\/repos\/[\w.-]+\/[\w.-]+$/.test(url)) return ok({ default_branch: "main" });
    if (url.includes("/commits/")) return ok({ sha: SHA });
    if (url.includes("/git/trees/") && !url.includes("recursive")) {
      return ok({ tree: [{ type: "blob", path: "src/a.js", sha: "blob1" }] });
    }
    if (url.includes("/contents/")) return ok({ content: "x" });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  impl.calls = calls;
  impl.exchanges = exchanges;
  return impl;
}

const visitorEnv = { BLINDMERGE_APP_PRIVATE_KEY: throwawayKey };

test("connect with an installation returns that installation's repos for the picker", async () => {
  const fetchImpl = fakeGitHubVisitor();
  const result = await hostedConnect(
    { installationId: "4242" }, { env: visitorEnv, fetchImpl });
  assert.equal(result.connected, true);
  assert.equal(result.installationId, "4242");
  assert.deepEqual(result.repos.map((r) => r.fullName), ["octo/other", "octo/widgets"]);
  assert.deepEqual(fetchImpl.exchanges, ["4242"]);
});

test("connect with a malformed installation ID fails cleanly and calls nothing", async () => {
  const fetchImpl = fakeGitHubVisitor();
  const result = await hostedConnect(
    { installationId: "junk" }, { env: visitorEnv, fetchImpl });
  assert.equal(result.connected, false);
  assert.match(result.reason, /No BlindMerge installation was named/);
  assert.equal(fetchImpl.calls.length, 0);
});

test("a visitor scan reads the repo under their token and dispatches under the service token", async () => {
  const fetchImpl = fakeGitHubVisitor();
  const result = await startHostedScan(
    { repo: "octo/widgets", installationId: "4242" }, { env: visitorEnv, fetchImpl });
  assert.equal(result.started, true);
  assert.equal(result.sha, SHA);
  assert.equal(result.installationId, "4242");
  assert.equal(result.scanId, scanIdFor("octo/widgets", SHA));
  // Both installations were minted for, each per use.
  assert.deepEqual([...fetchImpl.exchanges].sort(), ["189016655", "4242"]);
  // The repo reads carried the visitor's token.
  const meta = fetchImpl.calls.find((c) => c.url.endsWith("/repos/octo/widgets"));
  assert.equal(meta.authorization, "Bearer token-for-4242");
  // The dispatch carried the service token, and names the
  // visitor installation for the workflow's own check.
  const dispatch = fetchImpl.calls.find(
    (c) => c.method === "POST" && c.url.includes("/actions/workflows/"));
  assert.equal(dispatch.authorization, "Bearer token-for-189016655");
  assert.deepEqual(dispatch.body.inputs, {
    repo: "octo/widgets", sha: SHA,
    scan_id: scanIdFor("octo/widgets", SHA), installation_id: "4242",
  });
});

test("a scan for a repo outside the visitor's installation is refused and never dispatched", async () => {
  const fetchImpl = fakeGitHubVisitor();
  const result = await startHostedScan(
    { repo: "octo/secret", installationId: "4242" }, { env: visitorEnv, fetchImpl });
  assert.equal(result.started, false);
  assert.match(result.reason, /not one of the repos BlindMerge is installed on/);
  assert.ok(!fetchImpl.calls.some(
    (c) => c.method === "POST" && c.url.includes("/actions/workflows/")),
    "no dispatch may be sent for a foreign repo");
  assert.ok(!fetchImpl.calls.some((c) => c.url.includes("octo/secret")),
    "the foreign repo itself is never read");
});

test("a visitor's held wall reopens by repo and commit under the service token", async () => {
  const visitorScan = { ...sampleScan, repo: "octo/widgets" };
  const record = resultsRecord(visitorScan, "2026-12-06T00:00:00.000Z");
  const fetchImpl = fakeGitHubVisitor({ heldRecord: record });
  const held = await readHeldScan("octo/widgets", SHA, { env: visitorEnv, fetchImpl });
  assert.equal(held.found, true);
  assert.equal(held.record.repo, "octo/widgets");
  const artefactCall = fetchImpl.calls.find((c) => c.url.includes("/actions/artifacts"));
  assert.equal(artefactCall.authorization, "Bearer token-for-189016655");
});

test("a visitor picking a repo they already scanned is offered its held wall", async () => {
  const visitorScan = { ...sampleScan, repo: "octo/widgets" };
  const record = resultsRecord(visitorScan, "2026-12-06T00:00:00.000Z");
  const fetchImpl = fakeGitHubVisitor({ heldRecord: record });
  const held = await heldWallForRepo(
    { repo: "octo/widgets", installationId: "4242" }, { env: visitorEnv, fetchImpl });
  assert.equal(held.found, true);
  assert.equal(held.repo, "octo/widgets");
  assert.equal(held.sha, SHA);
  assert.equal(held.completedAt, "2026-12-06T00:00:00.000Z");
  assert.ok(!fetchImpl.calls.some(
    (c) => c.method === "POST" && c.url.includes("/actions/workflows/")),
    "the picker lookup must never dispatch a scan");
  // The repo read carried the visitor's token; the artefact
  // read carried the service token.
  const meta = fetchImpl.calls.find((c) => c.url.endsWith("/repos/octo/widgets"));
  assert.equal(meta.authorization, "Bearer token-for-4242");
  const artefactCall = fetchImpl.calls.find((c) => c.url.includes("/actions/artifacts"));
  assert.equal(artefactCall.authorization, "Bearer token-for-189016655");
});

test("a visitor picking a repo outside their installation gets no held-wall offer", async () => {
  const fetchImpl = fakeGitHubVisitor();
  const held = await heldWallForRepo(
    { repo: "octo/secret", installationId: "4242" }, { env: visitorEnv, fetchImpl });
  assert.equal(held.found, false);
  assert.match(held.reason, /not one of the repos BlindMerge is installed on/);
  assert.ok(!fetchImpl.calls.some((c) => c.url.includes("octo/secret")),
    "the foreign repo itself is never read");
});

test("scan page offers the held wall when a picked repo was already scanned", () => {
  const html = readFileSync(join(repoRoot, "scan.html"), "utf8");
  for (const line of [
    'id="held-view"',
    "You have already scanned this repo",
    'id="open-held-btn"',
    "Open held wall",
    'id="fresh-scan-btn"',
    "Choose another repo",
    "picking it offers the held wall for it first, and a fresh scan stays available",
    "&installation_id=",
    "function pickRepo(name)",
    "function showHeldOffer(held)",
  ]) {
    assert.ok(html.includes(line), `scan.html is missing: ${line}`);
  }
});

test("our own repo scans end to end through the new path (the regression case)", async () => {
  const fetchImpl = fakeGitHubVisitor();
  const connection = await hostedConnect(
    { installationId: "189016655" }, { env: visitorEnv, fetchImpl });
  assert.equal(connection.connected, true);
  assert.deepEqual(connection.repos.map((r) => r.fullName), [DEMONSTRATION_REPO]);
  const result = await startHostedScan(
    { repo: DEMONSTRATION_REPO, sha: SHA, installationId: "189016655" },
    { env: visitorEnv, fetchImpl });
  assert.equal(result.started, true);
  const dispatch = fetchImpl.calls.find(
    (c) => c.method === "POST" && c.url.includes("/actions/workflows/"));
  assert.equal(dispatch.body.inputs.installation_id, "189016655");
  assert.equal(dispatch.body.inputs.repo, DEMONSTRATION_REPO);
});

// ---------------------------------------------------------------------------
// The deployment must contain every module the api functions load.
// .vercelignore once excluded src/guard as tools-and-tests only; when
// src/scan/scan.js (which the api functions import through
// src/hosted/hosted.js) started importing the guard suggester, the
// deployed functions failed to load at all and every api route, the
// webhook included, answered 500 instead of running its handler.
// This test walks the api functions' static import chain and fails
// if .vercelignore excludes any module on it.

test("the deployment ships every module the api functions import", () => {
  const ignoreEntries = readFileSync(join(repoRoot, ".vercelignore"), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.replace(/^\//, ""));
  const isExcluded = (relPath) => ignoreEntries.some(
    (entry) => relPath === entry || relPath.startsWith(`${entry}/`));
  const seen = new Set();
  const queue = ["api/connect.js", "api/scan.js", "api/wall.js", "api/webhook.js"];
  while (queue.length > 0) {
    const rel = queue.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const source = readFileSync(join(repoRoot, rel), "utf8");
    for (const match of source.matchAll(/from\s+"(\.[^"]+)"/g)) {
      queue.push(join(dirname(rel), match[1]).split("\\").join("/"));
    }
  }
  const missing = [...seen].filter(isExcluded);
  assert.deepEqual(missing, [],
    `.vercelignore excludes modules the api functions import: ${missing.join(", ")}`);
});

// ---------------------------------------------------------------------------
// Every workflow job that runs a hosted tool must install the
// engine's dependencies before it runs the tool, whenever the
// tool's import chain reaches a package. The scan workflow's jobs
// run the hosted tools from a bare checkout of the engine (no
// node_modules), and the engine imports its runtime dependencies
// at module load. When the engine gained its first runtime
// dependencies and no job installed them, every hosted scan and
// PR check crashed on startup with ERR_MODULE_NOT_FOUND, the
// record and report steps never ran, and no check run or summary
// comment was ever posted. This test walks each hosted tool's
// static import chain, collects the packages it reaches, and
// fails if the job that runs the tool has no install step
// (npm ci in engine/) before the step that runs the tool. It
// also fails if a package on a chain is not declared in the
// engine's dependencies, since installing would not provide it.

test("the scan workflow installs the engine's dependencies before running tools that import packages", () => {
  const yml = readFileSync(join(repoRoot, ".github/workflows/blindmerge-scan.yml"), "utf8");
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const declared = new Set(Object.keys(pkg.dependencies ?? {}));
  const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
  const packageNameOf = (spec) => spec.startsWith("@")
    ? spec.split("/").slice(0, 2).join("/")
    : spec.split("/")[0];
  const packagesOnChain = (entry) => {
    const seen = new Set();
    const packages = new Set();
    const queue = [entry];
    while (queue.length > 0) {
      const rel = queue.pop();
      if (seen.has(rel)) continue;
      seen.add(rel);
      const source = readFileSync(join(repoRoot, rel), "utf8");
      // Match static imports in either quote style and dynamic
      // import() calls, so a module written in a different style
      // is still walked instead of being silently missed. The
      // keyword must be followed by whitespace or an opening
      // parenthesis: a string literal that merely ends in the
      // word import (the Python discovery module's
      // "aliased_import" node type, or its "import" binding
      // kind) is not an import statement, and reading it as one
      // invents a package from the code after it. That misread
      // stayed invisible until card 203 put the Python modules
      // on the hosted tools' import chain through the adapter
      // registry.
      for (const match of source.matchAll(/(?:from|import)(?:\s+|\s*\(\s*)["']([^"']+)["']/g)) {
        const spec = match[1];
        if (spec.startsWith(".")) {
          queue.push(join(dirname(rel), spec).split("\\").join("/"));
        } else if (!builtins.has(spec) && !builtins.has(packageNameOf(spec))) {
          packages.add(packageNameOf(spec));
        }
      }
    }
    return packages;
  };
  // Split the workflow into its jobs, then each job into its steps.
  const jobsSection = yml.slice(yml.indexOf("\njobs:"));
  const jobChunks = jobsSection.split(/\n(?=  [a-z][\w-]*:\n)/).slice(1);
  const problems = [];
  for (const chunk of jobChunks) {
    const jobName = chunk.match(/^  ([\w-]+):/)[1];
    const steps = chunk.split(/\n(?=      - )/).slice(1);
    let installSeen = false;
    for (const step of steps) {
      if (step.includes("working-directory: engine") && /run:\s*npm (ci|install)\b/.test(step)) {
        installSeen = true;
      }
      // Recognise a tool run under any path prefix (engine/tools/,
      // ./engine/tools/, or a bare tools/ from an engine working
      // directory), not only the exact form the workflow uses today.
      for (const match of step.matchAll(/node\s+(?:\.\/)?(?:[\w.-]+\/)*?tools\/([\w.-]+\.js)/g)) {
        const tool = `tools/${match[1]}`;
        const packages = packagesOnChain(tool);
        for (const name of packages) {
          if (!declared.has(name)) {
            problems.push(`${tool} imports ${name}, which package.json does not declare as a dependency`);
          }
        }
        if (packages.size > 0 && !installSeen) {
          problems.push(`job "${jobName}" runs ${tool}, whose import chain reaches ${[...packages].join(", ")}, but no step installs the engine's dependencies (npm ci in engine/) before it`);
        }
      }
    }
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

// ---------------------------------------------------------------------------
// The compiled language runners (Java, C#, C and C++) compile and
// run scanned code inside the execute job, so that job has to set
// their toolchains up before the scan or the PR check runs: a JDK
// for Java, the .NET SDK for C#, and gcc, g++ and clang for C and
// C++. The versions match the ones the locked benchmark corpora
// were recorded with (Temurin 17 for Java, the .NET 8 SDK for C#),
// and the job runs under TZ=Europe/London, the zone every locked
// corpus was recorded in, so date-sensitive ground truth
// reproduces. The fetch and report jobs run no scanned code, so
// they carry no toolchain setup.

test("the scan workflow sets up the compiled toolchains in the execute job before it runs a scan or check", () => {
  const yml = readFileSync(join(repoRoot, ".github/workflows/blindmerge-scan.yml"), "utf8");
  const jobsSection = yml.slice(yml.indexOf("\njobs:"));
  const jobChunks = jobsSection.split(/\n(?=  [a-z][\w-]*:\n)/).slice(1);
  const jobs = new Map(jobChunks.map((chunk) => [chunk.match(/^  ([\w-]+):/)[1], chunk]));
  const execute = jobs.get("execute");
  assert.ok(execute, "the workflow must have an execute job");
  for (const needle of [
    "actions/setup-java@v4",
    "java-version: '17'",
    "actions/setup-dotnet@v4",
    "dotnet-version: '8.0.x'",
    "gcc-13 g++-13 clang",
  ]) {
    assert.ok(execute.includes(needle), `the execute job must set up: ${needle}`);
  }
  const setupAt = execute.indexOf("actions/setup-java@v4");
  assert.ok(setupAt > -1 && setupAt < execute.indexOf("tools/run-hosted-scan.js"),
    "the toolchains must be set up before the scan runs");
  assert.ok(setupAt < execute.indexOf("tools/run-hosted-pr-check.js"),
    "the toolchains must be set up before the PR check runs");
  assert.ok(execute.includes("TZ: Europe/London"),
    "the execute job must run under TZ: Europe/London, the zone the locked corpora were recorded in");
  for (const jobName of ["fetch", "report"]) {
    const job = jobs.get(jobName);
    assert.ok(job && !job.includes("setup-java") && !job.includes("setup-dotnet"),
      `the ${jobName} job runs no scanned code and must not set up compiled toolchains`);
  }
});

// Every hosted install path (Vercel's install, and the scan
// workflow's npm ci steps in the engine checkout) runs npm with
// its default settings plus the committed .npmrc, so the .npmrc
// is part of the hosted contract. It sets legacy peer resolution,
// deliberately: tree-sitter-typescript 0.23.2, the latest
// published release, declares a peer range of tree-sitter
// ^0.21.0 while the repo runs tree-sitter 0.25, so a strict
// npm ci fails with ERESOLVE and no hosted path can install at
// all. The grammar itself runs under the 0.25 runtime
// (test/typescript.test.js parses with it), so legacy resolution
// is the recorded route, not an accident of one machine's npm
// config. This test pins both halves: the .npmrc setting must be
// present, and the peer mismatch recorded in the lockfile must
// still be the one that makes it necessary. If a future
// tree-sitter-typescript release widens its peer range to cover
// the installed tree-sitter, this test fails, and the .npmrc
// should be removed in the same change.

test("the committed .npmrc sets legacy peer resolution, and the lockfile still records the peer mismatch that needs it", () => {
  const npmrc = readFileSync(join(repoRoot, ".npmrc"), "utf8");
  assert.match(npmrc, /^legacy-peer-deps\s*=\s*true\s*$/m);
  const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
  const runtime = lock.packages["node_modules/tree-sitter"].version;
  const peerRange = lock.packages["node_modules/tree-sitter-typescript"].peerDependencies["tree-sitter"];
  const satisfiesCaret = (version, range) => {
    const m = range.match(/^\^(\d+)\.(\d+)\.(\d+)$/);
    assert.ok(m, `peer range ${range} is not the caret shape this test knows how to read`);
    const base = [Number(m[1]), Number(m[2]), Number(m[3])];
    const v = version.split(".").map(Number);
    const cmp = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    if (cmp(v, base) < 0) return false;
    const upper = base[0] > 0 ? [base[0] + 1, 0, 0] : base[1] > 0 ? [0, base[1] + 1, 0] : [0, 0, base[2] + 1];
    return cmp(v, upper) < 0;
  };
  assert.equal(satisfiesCaret(runtime, peerRange), false,
    `tree-sitter ${runtime} now satisfies tree-sitter-typescript's peer range ${peerRange}; the .npmrc legacy peer setting is no longer needed and should be removed`);
});
