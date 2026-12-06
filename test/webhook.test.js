// Webhook tests (card 114, PR 2). Run with: npm test
//
// Covers the BlindMerge app webhook's contract: a delivery is
// acted on only when its HMAC signature verifies against the
// webhook secret. Unsigned and badly signed deliveries are
// rejected with no token minted and no dispatch made, and a
// verified pull_request opened or synchronize delivery for an
// installed repo dispatches one pr-check run of the scan
// workflow, carrying only the run's inputs. Our own repo under
// its own installation is the regression case. GitHub is an
// injected fetch throughout: no network, and the secret used
// here is a test value that exists only in this file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";

import {
  handleWebhook, verifyWebhookSignature, parsePullRequestEvent,
  ENV_WEBHOOK_SECRET, SIGNATURE_REJECTED_REASON,
} from "../src/hosted/webhook.js";
import { scanIdFor } from "../src/hosted/hosted.js";
import webhookHandler from "../api/webhook.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "test-webhook-secret-not-a-real-one";
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

function sign(secret, body) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

function prPayload({ repo = "octo/widgets", prNumber = 12, action = "opened", installationId = 777 } = {}) {
  return JSON.stringify({
    action,
    number: prNumber,
    pull_request: {
      number: prNumber,
      title: "A change",
      html_url: `https://example/pr/${prNumber}`,
      head: { sha: HEAD_SHA, ref: "feature" },
      base: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ref: "main" },
    },
    repository: { full_name: repo },
    installation: { id: installationId },
  });
}

// A fake GitHub that records its calls and answers the workflow
// dispatch the way GitHub does (204, no body).
function recordingFetch() {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({
      url, method: options.method ?? "GET",
      authorization: options.headers?.Authorization ?? null,
      body: options.body ? JSON.parse(options.body) : null,
    });
    return { ok: true, status: 204, json: async () => ({}) };
  };
  impl.calls = calls;
  return impl;
}

function countingProvider(token = "service-token") {
  const provider = async () => { provider.calls += 1; return token; };
  provider.calls = 0;
  return provider;
}

const env = () => ({ [ENV_WEBHOOK_SECRET]: SECRET });

// ---------------------------------------------------------------------------
// Signature verification
// ---------------------------------------------------------------------------

test("signature verification accepts a correctly signed delivery and rejects the rest", () => {
  const body = prPayload();
  assert.equal(verifyWebhookSignature(SECRET, body, sign(SECRET, body)), true);
  assert.equal(verifyWebhookSignature(SECRET, Buffer.from(body), sign(SECRET, body)), true);
  // Wrong secret, tampered body, missing prefix, missing header.
  assert.equal(verifyWebhookSignature(SECRET, body, sign("another-secret", body)), false);
  assert.equal(verifyWebhookSignature(SECRET, `${body} `, sign(SECRET, body)), false);
  assert.equal(verifyWebhookSignature(SECRET, body, sign(SECRET, body).replace("sha256=", "")), false);
  assert.equal(verifyWebhookSignature(SECRET, body, undefined), false);
  assert.equal(verifyWebhookSignature("", body, sign(SECRET, body)), false);
});

test("the event parser takes the PR, repo and installation from the delivery", () => {
  const parsed = parsePullRequestEvent(JSON.parse(prPayload({ installationId: 189016655 })));
  assert.deepEqual(parsed, {
    repo: "octo/widgets", prNumber: 12, headSha: HEAD_SHA,
    baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", installationId: "189016655",
  });
  assert.equal(parsePullRequestEvent({ pull_request: { number: 1, head: { sha: "x" } } }), null);
  assert.equal(parsePullRequestEvent({}), null);
});

// ---------------------------------------------------------------------------
// Handling: dispatch on a verified delivery
// ---------------------------------------------------------------------------

test("a verified opened delivery dispatches one pr-check run with only the run's inputs", async () => {
  const fetchImpl = recordingFetch();
  const tokenProvider = countingProvider();
  const body = prPayload();
  const result = await handleWebhook({
    event: "pull_request", signature: sign(SECRET, body), rawBody: body,
    env: env(), fetchImpl, tokenProvider, siteUrl: "https://blindmerge.example",
  });
  assert.equal(result.status, 202);
  assert.equal(result.body.acted, true);
  assert.equal(tokenProvider.calls, 1);
  assert.equal(fetchImpl.calls.length, 1);
  const dispatch = fetchImpl.calls[0];
  assert.ok(dispatch.url.endsWith(
    "/repos/lj8-labs/BlindMerge/actions/workflows/blindmerge-scan.yml/dispatches"));
  assert.equal(dispatch.authorization, "Bearer " + "service-token");
  assert.deepEqual(dispatch.body, {
    ref: "main",
    inputs: {
      repo: "octo/widgets", sha: HEAD_SHA,
      scan_id: scanIdFor("octo/widgets", HEAD_SHA),
      installation_id: "777", kind: "pr-check", pr_number: "12",
      site_url: "https://blindmerge.example",
    },
  });
});

test("a verified synchronize delivery dispatches too", async () => {
  const fetchImpl = recordingFetch();
  const body = prPayload({ action: "synchronize" });
  const result = await handleWebhook({
    event: "pull_request", signature: sign(SECRET, body), rawBody: body,
    env: env(), fetchImpl, tokenProvider: countingProvider(),
  });
  assert.equal(result.status, 202);
  assert.equal(fetchImpl.calls.length, 1);
});

test("regression: our own repo under its own installation dispatches like any other", async () => {
  const fetchImpl = recordingFetch();
  const body = prPayload({ repo: "lj8-labs/BlindMerge", installationId: 189016655 });
  const result = await handleWebhook({
    event: "pull_request", signature: sign(SECRET, body), rawBody: body,
    env: env(), fetchImpl, tokenProvider: countingProvider(),
  });
  assert.equal(result.status, 202);
  assert.equal(fetchImpl.calls[0].body.inputs.repo, "lj8-labs/BlindMerge");
  assert.equal(fetchImpl.calls[0].body.inputs.installation_id, "189016655");
});

// ---------------------------------------------------------------------------
// Handling: rejection happens before any token or dispatch
// ---------------------------------------------------------------------------

test("an unsigned delivery is rejected with no token minted and no dispatch", async () => {
  const fetchImpl = recordingFetch();
  const tokenProvider = countingProvider();
  const result = await handleWebhook({
    event: "pull_request", signature: undefined, rawBody: prPayload(),
    env: env(), fetchImpl, tokenProvider,
  });
  assert.equal(result.status, 401);
  assert.equal(result.body.reason, SIGNATURE_REJECTED_REASON);
  assert.equal(tokenProvider.calls, 0);
  assert.equal(fetchImpl.calls.length, 0);
});

test("a badly signed delivery is rejected with no token minted and no dispatch", async () => {
  const fetchImpl = recordingFetch();
  const tokenProvider = countingProvider();
  const body = prPayload();
  for (const signature of [sign("forged-secret", body), sign(SECRET, `${body}x`)]) {
    const result = await handleWebhook({
      event: "pull_request", signature, rawBody: body,
      env: env(), fetchImpl, tokenProvider,
    });
    assert.equal(result.status, 401);
  }
  assert.equal(tokenProvider.calls, 0);
  assert.equal(fetchImpl.calls.length, 0);
});

test("with no webhook secret configured, deliveries are refused before anything else", async () => {
  const fetchImpl = recordingFetch();
  const tokenProvider = countingProvider();
  const body = prPayload();
  const result = await handleWebhook({
    event: "pull_request", signature: sign(SECRET, body), rawBody: body,
    env: {}, fetchImpl, tokenProvider,
  });
  assert.equal(result.status, 503);
  assert.match(result.body.reason, /BLINDMERGE_WEBHOOK_SECRET/);
  assert.equal(tokenProvider.calls, 0);
  assert.equal(fetchImpl.calls.length, 0);
});

test("verified deliveries that start no check are received and not acted on", async () => {
  const fetchImpl = recordingFetch();
  const tokenProvider = countingProvider();
  const pushBody = JSON.stringify({ ref: "refs/heads/main" });
  const push = await handleWebhook({
    event: "push", signature: sign(SECRET, pushBody), rawBody: pushBody,
    env: env(), fetchImpl, tokenProvider,
  });
  assert.equal(push.status, 200);
  assert.equal(push.body.acted, false);

  const closedBody = prPayload({ action: "closed" });
  const closed = await handleWebhook({
    event: "pull_request", signature: sign(SECRET, closedBody), rawBody: closedBody,
    env: env(), fetchImpl, tokenProvider,
  });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.acted, false);
  assert.equal(tokenProvider.calls, 0);
  assert.equal(fetchImpl.calls.length, 0);
});

// ---------------------------------------------------------------------------
// The api wrapper: raw body in, status out
// ---------------------------------------------------------------------------

function mockResponse() {
  return {
    statusCode: null, body: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
}

test("the api wrapper rejects a badly signed delivery and passes a verified one through", async () => {
  const hadSecret = process.env[ENV_WEBHOOK_SECRET];
  const hadKey = process.env.BLINDMERGE_APP_PRIVATE_KEY;
  process.env[ENV_WEBHOOK_SECRET] = SECRET;
  delete process.env.BLINDMERGE_APP_PRIVATE_KEY;
  try {
    const body = prPayload();
    const badRes = mockResponse();
    await webhookHandler({
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign("forged-secret", body),
        host: "blindmerge.example",
      },
      rawBody: Buffer.from(body),
    }, badRes);
    assert.equal(badRes.statusCode, 401);

    // A verified delivery gets past signature verification; with
    // no app private key configured in this environment it then
    // stops at the not-configured state (502), which proves the
    // signature gate is what let it through.
    const goodRes = mockResponse();
    await webhookHandler({
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-hub-signature-256": sign(SECRET, body),
        host: "blindmerge.example",
      },
      rawBody: Buffer.from(body),
    }, goodRes);
    assert.equal(goodRes.statusCode, 502);
    assert.match(goodRes.body.reason, /not configured/);
  } finally {
    if (hadSecret === undefined) delete process.env[ENV_WEBHOOK_SECRET];
    else process.env[ENV_WEBHOOK_SECRET] = hadSecret;
    if (hadKey === undefined) delete process.env.BLINDMERGE_APP_PRIVATE_KEY;
    else process.env.BLINDMERGE_APP_PRIVATE_KEY = hadKey;
  }
});

// ---------------------------------------------------------------------------
// The workflow carries the pr-check path
// ---------------------------------------------------------------------------

test("the scan workflow runs pr-check dispatches through fetch, execute and report", () => {
  const yml = readFileSync(join(repoRoot, ".github/workflows/blindmerge-scan.yml"), "utf8");
  assert.ok(yml.includes("kind:"), "the workflow takes a kind input");
  assert.ok(yml.includes("tools/fetch-pr-snapshot.js"));
  assert.ok(yml.includes("tools/run-hosted-pr-check.js"));
  assert.ok(yml.includes("tools/report-pr-check.js"));
  assert.ok(yml.includes("blindmerge-prcheck-${{ inputs.scan_id }}"));
  assert.ok(yml.includes("report:"));
  // The webhook secret is a Vercel env and app-settings value;
  // it is never an Actions value.
  assert.ok(!yml.includes("BLINDMERGE_WEBHOOK_SECRET"));
  // The execute job stays secret-free in both modes: the only
  // secret the workflow names is the app private key, in the
  // fetch and report jobs.
  assert.equal(yml.split("secrets.BLINDMERGE_APP_PRIVATE_KEY").length - 1, 2);
});
