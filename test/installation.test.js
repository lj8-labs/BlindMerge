// Per-installation tests (card 114). Run with: npm test
//
// Covers the visitor install flow's core: an installation ID
// is parsed strictly, tokens are minted for the installation
// named in the request (never a hardcoded one), the
// installation's repository list is read back from GitHub with
// that token, and the installed-repo check accepts a listed
// repo and refuses a foreign one in plain language before any
// other call. All with injected fakes: no network.
//
// The RSA keypair is generated inside this test run and never
// leaves it, exactly as in test/app-token.test.js.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

import {
  parseInstallationId, listInstallationRepos, verifyInstalledRepo,
  APP_INSTALL_URL, NO_INSTALLATION_REASON,
} from "../src/hosted/installation.js";

const throwawayKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" });
const ENV = { BLINDMERGE_APP_PRIVATE_KEY: throwawayKey };

const REPOS_BY_INSTALLATION = {
  "4242": [
    { full_name: "octo/widgets", private: true, default_branch: "main" },
    { full_name: "octo/other", private: false, default_branch: "trunk" },
  ],
  "189016655": [
    { full_name: "lj8-labs/BlindMerge", private: true, default_branch: "main" },
  ],
};

// Fake GitHub: the app token exchange mints a token named for
// the installation it was minted for, and the installation
// repository list answers per the token presented.
function fakeGitHub() {
  const calls = [];
  const exchanges = [];
  const impl = async (url, options = {}) => {
    const method = options.method ?? "GET";
    const authorization = options.headers?.Authorization ?? null;
    calls.push({ url, method, authorization });
    const ok = (json, status = 200) => ({ ok: true, status, json: async () => json });
    const exchange = url.match(/\/app\/installations\/(\d+)\/access_tokens$/);
    if (method === "POST" && exchange) {
      exchanges.push(exchange[1]);
      return ok({ token: `token-for-${exchange[1]}`, expires_at: "2026-12-06T02:00:00Z" }, 201);
    }
    if (url.includes("/installation/repositories")) {
      const id = (authorization ?? "").replace("Bearer token-for-", "");
      const repos = REPOS_BY_INSTALLATION[id] ?? [];
      return ok({ total_count: repos.length, repositories: repos });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  impl.calls = calls;
  impl.exchanges = exchanges;
  return impl;
}

test("the install link is the BlindMerge app's GitHub install page", () => {
  assert.equal(APP_INSTALL_URL, "https://github.com/apps/blindmerge/installations/new");
});

test("installation IDs are parsed strictly", () => {
  assert.equal(parseInstallationId("4242"), "4242");
  assert.equal(parseInstallationId(4242), "4242");
  assert.equal(parseInstallationId(" 4242 "), "4242");
  assert.equal(parseInstallationId("abc"), null);
  assert.equal(parseInstallationId("42x"), null);
  assert.equal(parseInstallationId("0"), null);
  assert.equal(parseInstallationId(""), null);
  assert.equal(parseInstallationId(undefined), null);
  assert.equal(parseInstallationId(null), null);
});

test("the repo list is read with a token minted for the named installation", async () => {
  const fetchImpl = fakeGitHub();
  const listed = await listInstallationRepos("4242", { env: ENV, fetchImpl });
  assert.equal(listed.ok, true);
  assert.equal(listed.installationId, "4242");
  assert.deepEqual(fetchImpl.exchanges, ["4242"]);
  assert.deepEqual(listed.repos, [
    { fullName: "octo/other", private: false, defaultBranch: "trunk" },
    { fullName: "octo/widgets", private: true, defaultBranch: "main" },
  ]);
  const listCall = fetchImpl.calls.find((c) => c.url.includes("/installation/repositories"));
  assert.equal(listCall.authorization, "Bearer token-for-4242");
});

test("a bad installation ID is refused before any call", async () => {
  const fetchImpl = fakeGitHub();
  const listed = await listInstallationRepos("not-an-installation", { env: ENV, fetchImpl });
  assert.equal(listed.ok, false);
  assert.equal(listed.reason, NO_INSTALLATION_REASON);
  assert.equal(fetchImpl.calls.length, 0);
});

test("with the app identity not configured, listing fails cleanly and calls nothing", async () => {
  const fetchImpl = fakeGitHub();
  const listed = await listInstallationRepos("4242", { env: {}, fetchImpl });
  assert.equal(listed.ok, false);
  assert.match(listed.reason, /not configured/);
  assert.equal(fetchImpl.calls.length, 0);
});

test("the installed-repo check accepts a repo in the installation's list", async () => {
  const fetchImpl = fakeGitHub();
  const check = await verifyInstalledRepo("octo/widgets", "4242", { env: ENV, fetchImpl });
  assert.equal(check.installed, true);
  assert.equal(check.repo.fullName, "octo/widgets");
  assert.equal(check.token, "token-for-4242");
});

test("the installed-repo check refuses a foreign repo in plain language", async () => {
  const fetchImpl = fakeGitHub();
  const check = await verifyInstalledRepo("octo/secret", "4242", { env: ENV, fetchImpl });
  assert.equal(check.installed, false);
  assert.match(check.reason, /not one of the repos BlindMerge is installed on/);
  // The only calls made were the mint and the list: the check
  // itself touches nothing in the foreign repo.
  assert.ok(fetchImpl.calls.every((c) =>
    c.url.includes("/app/installations/") || c.url.includes("/installation/repositories")));
});

test("our own repo is in its own installation's list (the regression case)", async () => {
  const fetchImpl = fakeGitHub();
  const check = await verifyInstalledRepo(
    "lj8-labs/BlindMerge", "189016655", { env: ENV, fetchImpl });
  assert.equal(check.installed, true);
  assert.equal(check.token, "token-for-189016655");
});
