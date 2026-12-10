// Per-installation access for the BlindMerge GitHub App.
//
// Originally the hosted flow knew exactly one installation:
// ours, on lj8-labs/BlindMerge. A visitor now installs the
// BlindMerge app on their own account or org and chooses the
// repos it can see (GitHub's standard app installation flow),
// and every hosted call for that visitor runs under THEIR
// installation:
//
//   - the install link below sends the visitor to GitHub's
//     install page for the app; the app's Setup URL (a
//     deployment step, named in the PR) brings them back to
//     /scan with ?installation_id=<id> in the address;
//   - tokens are minted per use for the installation named in
//     the request (src/hosted/app-token.js), never for a
//     hardcoded installation in the request path;
//   - a repo may only be connected or scanned when it is in
//     that installation's repository list, read back from
//     GitHub with the installation's own token. That check is
//     the installed-repo check that replaces the old v1
//     single-repo guards.
//
// The installation ID is a connection handle, not a password:
// it names which installation a request belongs to, the same
// way a held wall's repo and commit name that wall under the
// stated privacy model. It is never logged here and never
// appears in an error.
//
// All network access goes through an injectable fetch so tests
// run with no network, in the same style as the rest of the
// hosted code.
import { mintInstallationToken, NOT_CONFIGURED_REASON } from "./app-token.js";
const API_BASE = "https://api.github.com";
// Where the site sends a visitor to install the app. The app
// slug is "blindmerge".
export const APP_INSTALL_URL = "https://github.com/apps/blindmerge/installations/new";
// An installation ID is a plain integer in GitHub's URLs and
// API. Anything else in the request is not an installation and
// is refused before any call is made.
export function parseInstallationId(value) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
        return String(value);
    }
    if (typeof value === "string" && /^[1-9][0-9]*$/.test(value.trim())) {
        return value.trim();
    }
    return null;
}
export const NO_INSTALLATION_REASON = "No BlindMerge installation was named with this request. Install the " +
    "BlindMerge app on GitHub first, and GitHub will send you back here " +
    "with the installation named. Nothing was scanned and nothing was changed.";
export function notInstalledReason(repo) {
    return `${repo} is not one of the repos BlindMerge is installed on for this ` +
        "connection. Install the BlindMerge app on that repo, or choose one of " +
        "the repos it is already installed on. Nothing was scanned and nothing " +
        "was changed.";
}
function headers(token) {
    return {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    };
}
async function getJson(fetchImpl, token, url) {
    const response = await fetchImpl(url, { method: "GET", headers: headers(token) });
    if (!response.ok) {
        throw Object.assign(new Error(`GitHub replied with status ${response.status}`), {
            status: response.status,
        });
    }
    return response.json();
}
// Mint the token for one named installation, per use. The two
// injection seams mirror src/hosted/hosted.js: options.token
// supplies a token directly and options.tokenProvider supplies
// one; production passes neither and mints from the app private
// key in the environment. A token minted for a DIFFERENT
// installation must never be reused here, so when an explicit
// token seam is used the caller is responsible for its scope
// (the hosted entry points only pass seams through in tests).
export async function installationToken(installationId, options = {}) {
    if (typeof options.token === "string" && options.token) {
        return { token: options.token };
    }
    if (typeof options.tokenProvider === "function") {
        const provided = await options.tokenProvider();
        if (typeof provided === "string" && provided)
            return { token: provided };
        if (provided?.token)
            return { token: provided.token };
        return { token: null, reason: provided?.reason ?? NOT_CONFIGURED_REASON };
    }
    const minted = await mintInstallationToken({
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        env: options.env,
        installationId,
    });
    if (!minted.configured)
        return { token: null, reason: minted.reason };
    return { token: minted.token };
}
// List the repos one installation can see, with a token minted
// for that installation. GitHub's installation repository list
// is the authority for the installed-repo check: if a repo is
// not in this list, this connection may not touch it.
// Returns { ok: true, installationId, repos } where repos are
// { fullName, private, defaultBranch }, or { ok: false, reason }.
export async function listInstallationRepos(installationId, options = {}) {
    const id = parseInstallationId(installationId);
    if (!id)
        return { ok: false, reason: NO_INSTALLATION_REASON };
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const resolved = await installationToken(id, options);
    if (!resolved.token) {
        return { ok: false, reason: resolved.reason ?? NOT_CONFIGURED_REASON };
    }
    const token = resolved.token;
    const repos = [];
    let page = 1;
    // The list is paged; the bound keeps one connect from walking
    // an unbounded installation. 10 pages of 100 covers any
    // realistic v1 installation many times over.
    while (page <= 10) {
        const data = await getJson(fetchImpl, token, `${API_BASE}/installation/repositories?per_page=100&page=${page}`);
        const batch = data.repositories ?? [];
        for (const entry of batch) {
            if (entry?.full_name) {
                repos.push({
                    fullName: entry.full_name,
                    private: Boolean(entry.private),
                    defaultBranch: entry.default_branch ?? null,
                });
            }
        }
        const total = typeof data.total_count === "number" ? data.total_count : repos.length;
        if (batch.length < 100 || repos.length >= total)
            break;
        page += 1;
    }
    repos.sort((a, b) => (a.fullName < b.fullName ? -1 : a.fullName > b.fullName ? 1 : 0));
    return { ok: true, installationId: id, repos, token };
}
// The installed-repo check: is this repo in this installation's
// repository list? Returns { installed: true, repo } with the
// listed entry, or { installed: false, reason } in plain
// language. This is the one check every visitor-facing connect
// and scan goes through.
export async function verifyInstalledRepo(repo, installationId, options = {}) {
    const listed = await listInstallationRepos(installationId, options);
    if (!listed.ok)
        return { installed: false, reason: listed.reason };
    const entry = listed.repos.find((r) => r.fullName === repo);
    if (!entry)
        return { installed: false, reason: notInstalledReason(repo) };
    return { installed: true, repo: entry, token: listed.token, installationId: listed.installationId };
}
