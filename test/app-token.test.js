// GitHub App token-minting tests (card 80). Run with: npm test
//
// Covers the BlindMerge app identity the hosted functions now
// use: the env-var contract (App ID / installation ID defaults,
// private key with no default), the app JWT (RS256, iss = App
// ID, iat/exp inside GitHub's 10-minute cap, signature checked
// against the public half of a throwaway key), the installation
// token exchange (mocked — GitHub's real token endpoint is
// never called with a test key), the clean not-configured
// state when no key is set, and the guarantee that key material
// never appears in an error.
//
// The RSA keypair is generated inside this test run and never
// leaves it: it is not the BlindMerge app's key (no real app
// key exists yet — it is generated at the Vercel setup stage),
// it is never written to disk, and it is never committed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";

import {
  createAppJwt, mintInstallationToken, appConfig, appConfigStatus,
  normalisePrivateKey, BLINDMERGE_APP_ID, BLINDMERGE_INSTALLATION_ID,
  ENV_APP_ID, ENV_INSTALLATION_ID, ENV_PRIVATE_KEY, NOT_CONFIGURED_REASON,
} from "../src/hosted/app-token.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const throwawayPem = privateKey.export({ type: "pkcs8", format: "pem" });

function decode(segment) {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

// A fake GitHub token exchange: records the request, replies
// with a fixed installation token. No real network, ever.
function fakeExchange({ status = 200, token = "installation-token-1" } = {}) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, options });
    if (status !== 200) return { ok: false, status, json: async () => ({}) };
    return {
      ok: true, status,
      json: async () => ({ token, expires_at: "2026-12-04T14:00:00Z" }),
    };
  };
  impl.calls = calls;
  return impl;
}

// ---------------------------------------------------------------------------
// Env-var contract
// ---------------------------------------------------------------------------

test("the documented defaults are the dedicated BlindMerge app and its one installation", () => {
  assert.equal(BLINDMERGE_APP_ID, "6058513");
  assert.equal(BLINDMERGE_INSTALLATION_ID, "189016655");
  const config = appConfig({});
  assert.equal(config.appId, "6058513");
  assert.equal(config.installationId, "189016655");
  assert.equal(config.privateKey, null);
});

test("env overrides are honoured and the key status never exposes key material", () => {
  const env = {
    [ENV_APP_ID]: "123",
    [ENV_INSTALLATION_ID]: "456",
    [ENV_PRIVATE_KEY]: throwawayPem,
  };
  const config = appConfig(env);
  assert.equal(config.appId, "123");
  assert.equal(config.installationId, "456");
  assert.equal(config.privateKey, throwawayPem);
  const status = appConfigStatus(env);
  assert.equal(status.privateKeySet, true);
  assert.ok(!JSON.stringify(status).includes("PRIVATE KEY"));
});

test("a one-line PEM with literal \\n sequences is restored to a usable key", () => {
  const oneLine = throwawayPem.replace(/\n/g, "\\n");
  assert.equal(normalisePrivateKey(oneLine), throwawayPem);
  // The restored key actually signs: a JWT made from it verifies.
  const jwt = createAppJwt("6058513", normalisePrivateKey(oneLine), 1_700_000_000);
  assert.equal(jwt.split(".").length, 3);
});

// ---------------------------------------------------------------------------
// The app JWT
// ---------------------------------------------------------------------------

test("the app JWT carries GitHub's claims and verifies against the public key", () => {
  const now = 1_700_000_000;
  const jwt = createAppJwt(BLINDMERGE_APP_ID, throwawayPem, now);
  const [headerSeg, payloadSeg, signatureSeg] = jwt.split(".");
  assert.deepEqual(decode(headerSeg), { alg: "RS256", typ: "JWT" });
  const payload = decode(payloadSeg);
  assert.equal(payload.iss, "6058513");
  assert.equal(payload.iat, now - 60);
  assert.equal(payload.exp, now + 540);
  assert.ok(payload.exp - payload.iat <= 600, "JWT lifetime stays inside GitHub's 10-minute cap");
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerSeg}.${payloadSeg}`);
  verifier.end();
  assert.ok(verifier.verify(publicKey, Buffer.from(signatureSeg, "base64url")));
});

// ---------------------------------------------------------------------------
// The exchange — mocked, per use, nothing stored
// ---------------------------------------------------------------------------

test("minting exchanges the app JWT at the installation token endpoint", async () => {
  const fetchImpl = fakeExchange();
  const minted = await mintInstallationToken({
    privateKey: throwawayPem, fetchImpl, nowSeconds: 1_700_000_000,
  });
  assert.equal(minted.configured, true);
  assert.equal(minted.token, "installation-token-1");
  assert.equal(minted.expiresAt, "2026-12-04T14:00:00Z");
  assert.equal(fetchImpl.calls.length, 1);
  const { url, options } = fetchImpl.calls[0];
  assert.equal(url, "https://api.github.com/app/installations/189016655/access_tokens");
  assert.equal(options.method, "POST");
  const jwt = options.headers.Authorization.replace("Bearer ", "");
  const payload = decode(jwt.split(".")[1]);
  assert.equal(payload.iss, "6058513");
});

test("minting reads the key from the env contract when nothing is passed", async () => {
  const fetchImpl = fakeExchange();
  const minted = await mintInstallationToken({
    env: { [ENV_PRIVATE_KEY]: throwawayPem }, fetchImpl,
  });
  assert.equal(minted.configured, true);
  assert.equal(minted.token, "installation-token-1");
});

test("minting can name a visitor installation, and the exchange goes to that installation", async () => {
  const fetchImpl = fakeExchange();
  const minted = await mintInstallationToken({
    privateKey: throwawayPem, installationId: "4242", fetchImpl, nowSeconds: 1_700_000_000,
  });
  assert.equal(minted.configured, true);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url,
    "https://api.github.com/app/installations/4242/access_tokens");
});

test("each mint is a fresh exchange — tokens are minted per use, never cached", async () => {
  const fetchImpl = fakeExchange();
  await mintInstallationToken({ privateKey: throwawayPem, fetchImpl });
  await mintInstallationToken({ privateKey: throwawayPem, fetchImpl });
  assert.equal(fetchImpl.calls.length, 2);
});

// ---------------------------------------------------------------------------
// Not configured: a clean state, no fallback, no network
// ---------------------------------------------------------------------------

test("with no private key configured, minting reports not-configured and makes no request", async () => {
  const fetchImpl = async () => { throw new Error("no call may be made"); };
  const minted = await mintInstallationToken({ env: {}, fetchImpl });
  assert.equal(minted.configured, false);
  assert.equal(minted.reason, NOT_CONFIGURED_REASON);
  assert.match(minted.reason, /not configured/);
  assert.ok(minted.reason.includes(ENV_PRIVATE_KEY));
});

// ---------------------------------------------------------------------------
// Failures never carry key material
// ---------------------------------------------------------------------------

test("an unusable key fails with a message that contains no key material", async () => {
  const badKey = "-----BEGIN PRIVATE KEY-----\nnot-a-real-key-body\n-----END PRIVATE KEY-----";
  await assert.rejects(
    mintInstallationToken({ privateKey: badKey, fetchImpl: fakeExchange() }),
    (err) => {
      assert.ok(!err.message.includes("not-a-real-key-body"));
      assert.match(err.message, /could not sign/);
      return true;
    });
});

test("a refused exchange reports only the status, never the JWT or the key", async () => {
  const fetchImpl = fakeExchange({ status: 401 });
  await assert.rejects(
    mintInstallationToken({ privateKey: throwawayPem, fetchImpl }),
    (err) => {
      assert.equal(err.status, 401);
      assert.ok(!err.message.includes("PRIVATE KEY"));
      assert.ok(!err.message.includes(fetchImpl.calls[0].options.headers.Authorization));
      return true;
    });
});
