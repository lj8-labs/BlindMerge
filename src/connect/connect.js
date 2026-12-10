// Repo connect for BlindMerge v1.
//
// Implements §2 of the v1 acceptance criteria: a repo is connected
// when it is identified by its full name (owner/name) with the
// default-branch HEAD SHA recorded (C1), readable under the
// app-token identity — metadata, file tree and file contents at that
// SHA (C2) — through read access only (C3: every request here is a
// GET; this module contains no write call of any kind). V1 supports
// one connected repo at a time (C4): connecting a second repo
// replaces the first. Disconnect (C5) clears the connection; after
// it, no further reads are made and the repo reports as not
// connected.
//
// Scope boundary (C6/C7): a repo may be
// connected when the connection's identity is entitled to it.
// The default stays the demonstration repo. A hosted visitor
// connection passes the repo list of the BlindMerge app
// installation it runs under (options.installedRepos, read back
// from GitHub by src/hosted/installation.js), and then exactly
// those repos may connect: the installed-repo check. Any other
// repo is refused in plain language before any request is made.
// The identity is the app-token setup (C8): the caller passes
// the installation token (or sets BLINDMERGE_GITHUB_TOKEN); the
// token is used only in the Authorization header, never recorded
// in the connection state and never logged. If a read fails,
// connect fails visibly, names the failing step, and leaves no
// half-connected state (C2).
//
// All network access goes through an injectable fetch so tests run
// with no network. Deterministic: the same repo state always records
// the same connection.
export const DEMONSTRATION_REPO = "lj8-labs/BlindMerge";
const API_BASE = "https://api.github.com";
let current = null; // { repo, headSha, defaultBranch, connectedAt* }
let currentToken = null;
// *connectedAt is bookkeeping for the caller only; it never enters
// any scan or discovery result, so determinism of results is intact.
function plainFailure(step, detail) {
    return {
        connected: false,
        repo: null,
        headSha: null,
        step,
        reason: `Could not connect: the ${step} step failed: ${detail}. ` +
            "The repo is not connected and no scan can run against it.",
    };
}
async function getJson(fetchImpl, token, url, step) {
    let response;
    try {
        response = await fetchImpl(url, {
            method: "GET",
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        });
    }
    catch (err) {
        throw Object.assign(new Error(`the request did not complete (${err.message})`), { step });
    }
    if (!response.ok) {
        const hint = response.status === 401 || response.status === 403
            ? "the app token was refused; check it is a GitHub App token with read access"
            : response.status === 404
                ? "the repo was not found under this identity, or the token cannot see it"
                : `GitHub replied with status ${response.status}`;
        throw Object.assign(new Error(hint), { step });
    }
    return response.json();
}
// Connect a repo. `repo` must be "owner/name".
// Options: { token, fetchImpl, allowRepo, installedRepos }:
// allowRepo exists so tests can exercise the flow against a
// fixture name; installedRepos is the hosted path's installed-
// repo check (the full names of the repos the caller's
// BlindMerge app installation can see). Production callers pass
// one of those two, or leave both unset and only
// DEMONSTRATION_REPO is accepted.
export async function connectRepo(repo, options = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const token = options.token ?? process.env.BLINDMERGE_GITHUB_TOKEN ?? null;
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
        return plainFailure("identify the repo", "a repo is named as owner/name, for example lj8-labs/BlindMerge");
    }
    if (Array.isArray(options.installedRepos)) {
        if (!options.installedRepos.includes(repo)) {
            return plainFailure("identify the repo", `${repo} is not one of the repos BlindMerge is installed on for this ` +
                "connection. Install the BlindMerge app on that repo, or choose one " +
                "of the repos it is already installed on");
        }
    }
    else {
        const allowed = options.allowRepo ?? DEMONSTRATION_REPO;
        if (repo !== allowed) {
            return plainFailure("identify the repo", `${repo} is outside the v1 scope: only ${allowed} can be connected ` +
                "and any other repo is refused");
        }
    }
    if (!token) {
        return plainFailure("read repo metadata", "no app token was supplied, so no read could be attempted");
    }
    if (typeof fetchImpl !== "function") {
        return plainFailure("read repo metadata", "no fetch implementation is available");
    }
    // A failed connect must leave no half-connected state (C2): clear
    // any previous connection up front; it is only restored by success.
    current = null;
    currentToken = null;
    try {
        const meta = await getJson(fetchImpl, token, `${API_BASE}/repos/${repo}`, "read repo metadata");
        const defaultBranch = meta.default_branch;
        if (!defaultBranch) {
            throw Object.assign(new Error("the metadata named no default branch"), {
                step: "read repo metadata",
            });
        }
        const head = await getJson(fetchImpl, token, `${API_BASE}/repos/${repo}/commits/${encodeURIComponent(defaultBranch)}`, "record the HEAD commit");
        const headSha = head.sha;
        if (!headSha) {
            throw Object.assign(new Error("the HEAD lookup returned no commit SHA"), {
                step: "record the HEAD commit",
            });
        }
        // C2 readability: list the tree and read one file's contents at
        // the recorded SHA, so "connected" means all three reads work.
        const tree = await getJson(fetchImpl, token, `${API_BASE}/repos/${repo}/git/trees/${headSha}`, "list the file tree");
        const firstBlob = Array.isArray(tree.tree)
            ? tree.tree.find((entry) => entry.type === "blob")
            : null;
        if (firstBlob) {
            await getJson(fetchImpl, token, `${API_BASE}/repos/${repo}/contents/${firstBlob.path}?ref=${headSha}`, "read file contents");
        }
        current = { repo, headSha, defaultBranch };
        currentToken = token;
        return { connected: true, repo, headSha, defaultBranch };
    }
    catch (err) {
        current = null;
        currentToken = null;
        return plainFailure(err.step ?? "read repo metadata", err.message);
    }
}
export function getConnection() {
    return current ? { ...current } : null;
}
export function disconnect() {
    const was = current ? current.repo : null;
    current = null;
    currentToken = null;
    return { connected: false, repo: was };
}
// Read the full file tree of the connected repo at its recorded SHA
// (GET only), as [{ path, source }] for discovery. Refuses, in plain
// language, when nothing is connected (C5). Bounded by the same
// 1,000-file walk bound discovery applies.
export async function readConnectedTree(options = {}) {
    if (!current) {
        return { ok: false, reason: "Not connected: connect a repo before scanning it." };
    }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const { repo, headSha } = current;
    try {
        const tree = await getJson(fetchImpl, currentToken, `${API_BASE}/repos/${repo}/git/trees/${headSha}?recursive=1`, "list the file tree");
        if (tree.truncated) {
            return { ok: false, reason: "Could not read the connected repo: GitHub returned a truncated file tree for this repo, so a scan would silently miss files. Nothing was scanned." };
        }
        const blobs = (tree.tree ?? []).filter((entry) => entry.type === "blob");
        const files = [];
        for (const blob of blobs) {
            const data = await getJson(fetchImpl, currentToken, `${API_BASE}/repos/${repo}/git/blobs/${blob.sha}`, "read file contents");
            const source = data.encoding === "base64"
                ? Buffer.from(data.content ?? "", "base64").toString("utf8")
                : String(data.content ?? "");
            files.push({ path: blob.path, source });
        }
        files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        return { ok: true, repo, headSha, files };
    }
    catch (err) {
        return { ok: false, reason: `Could not read the connected repo: ${err.message}` };
    }
}
