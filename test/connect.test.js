// Repo connect tests (card 49). Run with: npm test
//
// Covers the §2 acceptance behaviour with an injected fetch — no
// network: connect records the repo and its HEAD SHA (C1), all three
// reads must work (C2), every request is a GET (C3), one repo at a
// time (C4), disconnect stops reads (C5), the v1 scope boundary
// refuses other repos before any request (C6/C7), and a failing
// token fails visibly with the step named and no half state (C2).

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  connectRepo, disconnect, getConnection, readConnectedTree,
  DEMONSTRATION_REPO,
} from "../src/connect/connect.js";

function fakeFetch({ failAt = null, sha = "abc123" } = {}) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, method: options.method });
    const fail = (status) => ({ ok: false, status, json: async () => ({}) });
    if (failAt === "meta" && url.endsWith(`/repos/${DEMONSTRATION_REPO}`)) return fail(403);
    if (url.endsWith(`/repos/${DEMONSTRATION_REPO}`)) {
      return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
    }
    if (url.includes("/commits/")) {
      if (failAt === "head") return fail(500);
      return { ok: true, status: 200, json: async () => ({ sha }) };
    }
    if (url.includes("/git/trees/") && !url.includes("recursive")) {
      return { ok: true, status: 200, json: async () => ({
        tree: [{ type: "blob", path: "src/a.js", sha: "blob1" }],
      }) };
    }
    if (url.includes("/git/trees/")) {
      return { ok: true, status: 200, json: async () => ({
        tree: [{ type: "blob", path: "src/a.js", sha: "blob1" }],
      }) };
    }
    if (url.includes("/contents/")) {
      return { ok: true, status: 200, json: async () => ({ content: "x" }) };
    }
    if (url.includes("/git/blobs/")) {
      return { ok: true, status: 200, json: async () => ({
        encoding: "base64",
        content: Buffer.from("function a(x) { return x; }").toString("base64"),
      }) };
    }
    return fail(404);
  };
  impl.calls = calls;
  return impl;
}

test("connect records the repo and the HEAD SHA it will scan", async () => {
  disconnect();
  const fetchImpl = fakeFetch();
  const result = await connectRepo(DEMONSTRATION_REPO, { token: "test-token", fetchImpl });
  assert.equal(result.connected, true);
  assert.equal(result.repo, DEMONSTRATION_REPO);
  assert.equal(result.headSha, "abc123");
  assert.deepEqual(getConnection(), {
    repo: DEMONSTRATION_REPO, headSha: "abc123", defaultBranch: "main",
  });
  // Read access only: every request the connect flow made was a GET.
  assert.ok(fetchImpl.calls.length >= 4);
  assert.ok(fetchImpl.calls.every((call) => call.method === "GET"));
});

test("connecting a second repo replaces the first (one at a time)", async () => {
  disconnect();
  await connectRepo(DEMONSTRATION_REPO, { token: "t", fetchImpl: fakeFetch({ sha: "first" }) });
  const second = await connectRepo(DEMONSTRATION_REPO, { token: "t", fetchImpl: fakeFetch({ sha: "second" }) });
  assert.equal(second.headSha, "second");
  assert.equal(getConnection().headSha, "second");
});

test("a repo outside the v1 scope is refused before any request", async () => {
  disconnect();
  const fetchImpl = fakeFetch();
  const result = await connectRepo("someone/else", { token: "t", fetchImpl });
  assert.equal(result.connected, false);
  assert.match(result.reason, /outside the v1 scope/);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(getConnection(), null);
});

test("a refused token fails visibly, names the step, leaves no half state", async () => {
  disconnect();
  const result = await connectRepo(DEMONSTRATION_REPO, {
    token: "bad-token", fetchImpl: fakeFetch({ failAt: "meta" }),
  });
  assert.equal(result.connected, false);
  assert.match(result.reason, /read repo metadata/);
  assert.match(result.reason, /app token was refused/);
  assert.equal(getConnection(), null);
});

test("a failure mid-connect also leaves no half-connected state", async () => {
  disconnect();
  await connectRepo(DEMONSTRATION_REPO, { token: "t", fetchImpl: fakeFetch({ sha: "kept" }) });
  const result = await connectRepo(DEMONSTRATION_REPO, {
    token: "t", fetchImpl: fakeFetch({ failAt: "head" }),
  });
  assert.equal(result.connected, false);
  assert.equal(getConnection(), null);
});

test("after disconnect, reading the tree refuses in plain language", async () => {
  disconnect();
  await connectRepo(DEMONSTRATION_REPO, { token: "t", fetchImpl: fakeFetch() });
  disconnect();
  assert.equal(getConnection(), null);
  const tree = await readConnectedTree({ fetchImpl: fakeFetch() });
  assert.equal(tree.ok, false);
  assert.match(tree.reason, /Not connected/);
});

test("the connected tree reads file contents at the recorded SHA", async () => {
  disconnect();
  const fetchImpl = fakeFetch();
  await connectRepo(DEMONSTRATION_REPO, { token: "t", fetchImpl });
  const tree = await readConnectedTree({ fetchImpl });
  assert.equal(tree.ok, true);
  assert.equal(tree.headSha, "abc123");
  assert.deepEqual(tree.files, [
    { path: "src/a.js", source: "function a(x) { return x; }" },
  ]);
  disconnect();
});

test("a truncated tree response fails plainly instead of scanning a partial tree", async () => {
  disconnect();
  const base = fakeFetch();
  const fetchImpl = async (url, options) => {
    const res = await base(url, options);
    if (url.includes("/git/trees/") && url.includes("recursive")) {
      return { ok: true, status: 200, json: async () => ({ tree: [], truncated: true }) };
    }
    return res;
  };
  await connectRepo(DEMONSTRATION_REPO, { token: "t", fetchImpl });
  const tree = await readConnectedTree({ fetchImpl });
  assert.equal(tree.ok, false);
  assert.match(tree.reason, /truncated/);
  disconnect();
});
