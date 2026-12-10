// GitHub access for the PR integration.
//
// The two permitted writes of v1 (§1.5, §5.4 P11) live here and
// nowhere else in the PR path: one check run per head SHA, and one
// summary comment per PR, updated in place on re-runs (P12).
// Everything else in this module is a GET. No code is ever written
// to anyone's repo: no commits, no branch or file writes, no
// labels, no reviews, no merges.
//
// Identity (§1.6): every request carries the app token the caller
// supplies: in the hosted path the BlindMerge GitHub App's
// installation token for the repo's own installation, minted per
// use by the caller (that is the identity users see on the check
// and the comment: blindmerge[bot]); a local
// demonstration tool passes its own GitHub App token, or sets
// BLINDMERGE_GITHUB_TOKEN. If a request is
// refused, the failure is reported in plain language and nothing
// falls back to any other identity.
//
// Scope (P2): this module acts on the repos
// of the caller's BlindMerge app installation: the caller passes
// the installation's repo list (options.installedRepos, read back
// from GitHub by src/hosted/installation.js) and any repo outside
// it is refused before any request is made. That installed-repo
// check is the same one the hosted connect and scan paths run.
// (With no list passed, the original v1 boundary stands: only the
// demonstration repo, lj8-labs/BlindMerge, or the single repo a
// test names through the allowRepo option, exactly as the connect
// module allows.)
//
// Rate-limit and payload discipline follow the check-run API
// spike: the installation token is supplied once and reused, the
// comment is updated in place rather than reposted, payloads are
// budget-checked by the comment module before they are sent, and
// a refused request is never retried in a tight loop — this
// module makes each call once and reports the outcome.
import { DEMONSTRATION_REPO } from "../connect/connect.js";
import { COMMENT_MARKER } from "./comment.js";
const API_BASE = "https://api.github.com";
export const CHECK_NAME = "BlindMerge";
function headers(token) {
    return {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
    };
}
async function request(fetchImpl, token, method, path, body) {
    let response;
    try {
        response = await fetchImpl(`${API_BASE}${path}`, {
            method,
            headers: headers(token),
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    }
    catch (err) {
        throw new Error(`the ${method} ${path} request did not complete (${err.message})`);
    }
    if (!response.ok) {
        let detail = "";
        try {
            const data = await response.json();
            if (data && data.message)
                detail = `: ${data.message}`;
        }
        catch { /* a refusal without a body still reports its status */ }
        const hint = response.status === 401 || response.status === 403
            ? "the app token was refused; for a check run this usually means the app does not hold the checks permission at the level this call needs"
            : response.status === 404
                ? "the repo or pull request was not found under this identity, or the token cannot see it"
                : `GitHub replied with status ${response.status}`;
        throw new Error(`${method} ${path} failed: ${hint}${detail}`);
    }
    if (response.status === 204)
        return null;
    return response.json();
}
function context(options) {
    const repo = options.repo ?? DEMONSTRATION_REPO;
    // The installed-repo check: when the caller passes
    // the repo list of the BlindMerge app installation this call
    // runs under, exactly those repos may be acted on, the same
    // rule src/connect/connect.js applies to connects. With no
    // list passed, the v1 boundary below stands.
    if (Array.isArray(options.installedRepos)) {
        if (!options.installedRepos.includes(repo)) {
            throw new Error(`${repo} is not one of the repos BlindMerge is installed on for this ` +
                "connection. Install the BlindMerge app on that repo, or choose one of " +
                "the repos it is already installed on. Nothing was posted and nothing was changed.");
        }
    }
    else {
        const allowed = options.allowRepo ?? DEMONSTRATION_REPO;
        if (repo !== allowed) {
            throw new Error(`${repo} is outside the v1 scope: only ${allowed} gets BlindMerge checks and comments ` +
                "and any other repo is refused");
        }
    }
    const token = options.token ?? process.env.BLINDMERGE_GITHUB_TOKEN ?? null;
    if (!token)
        throw new Error("no app token was supplied, so no GitHub call could be attempted");
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function")
        throw new Error("no fetch implementation is available");
    return { repo, token, fetchImpl };
}
// Read the PR: head and base SHAs are what a check run is recorded
// against (P1) and what the two trees are read at.
export async function getPullRequest(prNumber, options = {}) {
    const { repo, token, fetchImpl } = context(options);
    const pr = await request(fetchImpl, token, "GET", `/repos/${repo}/pulls/${prNumber}`);
    return {
        number: pr.number,
        title: pr.title,
        state: pr.state,
        htmlUrl: pr.html_url,
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        baseSha: pr.base.sha,
        baseRef: pr.base.ref,
    };
}
// The PR's changed-file list, in the shape findChangedFunctions
// consumes. Pages are followed until a short page arrives.
export async function listPullRequestFiles(prNumber, options = {}) {
    const { repo, token, fetchImpl } = context(options);
    const files = [];
    for (let page = 1; page <= 10; page += 1) {
        const batch = await request(fetchImpl, token, "GET", `/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`);
        for (const entry of batch) {
            files.push({
                filename: entry.filename,
                status: entry.status,
                ...(entry.previous_filename ? { previous_filename: entry.previous_filename } : {}),
            });
        }
        if (batch.length < 100)
            break;
    }
    return files;
}
// Read the JavaScript files of a tree at an exact SHA, as
// [{ path, source }] for discovery and the check. Non-JavaScript
// blobs are listed by the tree call but their contents are never
// fetched — no function can live in them in v1 (§1.1). A truncated
// tree is an error, never a partial read presented as whole.
export async function readJsTreeAtSha(sha, options = {}) {
    const { repo, token, fetchImpl } = context(options);
    const tree = await request(fetchImpl, token, "GET", `/repos/${repo}/git/trees/${sha}?recursive=1`);
    if (tree.truncated) {
        throw new Error("GitHub returned a truncated file tree for this commit, so reading it would silently miss files");
    }
    const blobs = (tree.tree ?? []).filter((entry) => entry.type === "blob" && /\.(?:js|mjs|cjs)$/i.test(entry.path) &&
        !entry.path.split("/").includes("node_modules"));
    const files = [];
    for (const blob of blobs) {
        const data = await request(fetchImpl, token, "GET", `/repos/${repo}/git/blobs/${blob.sha}`);
        const source = data.encoding === "base64"
            ? Buffer.from(data.content ?? "", "base64").toString("utf8")
            : String(data.content ?? "");
        files.push({ path: blob.path, source });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return files;
}
// Create the one check run for a head SHA and complete it in a
// second call (the spike's C6 shape: one run, created in progress
// and then completed with its output — never left incomplete, C8).
// Returns the check run's id and URL.
export async function postCheckRun({ headSha, conclusion, output, detailsUrl }, options = {}) {
    const { repo, token, fetchImpl } = context(options);
    const created = await request(fetchImpl, token, "POST", `/repos/${repo}/check-runs`, {
        name: CHECK_NAME,
        head_sha: headSha,
        status: "in_progress",
        output: { title: output.title, summary: output.summary },
        ...(detailsUrl ? { details_url: detailsUrl } : {}),
    });
    let completed;
    try {
        completed = await request(fetchImpl, token, "PATCH", `/repos/${repo}/check-runs/${created.id}`, {
            status: "completed",
            conclusion,
            output: { title: output.title, summary: output.summary, text: output.text },
        });
    }
    catch (err) {
        // Recovery: a created run must not be left sitting in
        // progress if completing it fails. Make one attempt to close
        // it as neutral, stating plainly that the judged completion
        // did not land — then still surface the original failure, so
        // the caller never mistakes the recovery for the judged
        // result and still posts the summary comment.
        try {
            await request(fetchImpl, token, "PATCH", `/repos/${repo}/check-runs/${created.id}`, {
                status: "completed",
                conclusion: "neutral",
                output: {
                    title: "BlindMerge: check run could not be completed as judged",
                    summary: "The check run was created but completing it with the judged result failed, " +
                        "so it has been closed as neutral rather than left in progress. " +
                        "The summary comment on the pull request carries the run's result.",
                },
            });
        }
        catch { /* the original failure below is the one reported */ }
        throw err;
    }
    return { id: completed.id ?? created.id, htmlUrl: completed.html_url ?? created.html_url ?? null };
}
// Find the integration's one existing summary comment on a PR, by
// its marker. Returns { id } or null.
export async function findSummaryComment(prNumber, options = {}) {
    const { repo, token, fetchImpl } = context(options);
    for (let page = 1; page <= 10; page += 1) {
        const batch = await request(fetchImpl, token, "GET", `/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`);
        for (const comment of batch) {
            if (typeof comment.body === "string" && comment.body.includes(COMMENT_MARKER)) {
                return { id: comment.id };
            }
        }
        if (batch.length < 100)
            break;
    }
    return null;
}
// Post the summary comment, or update the existing one in place
// (P12: exactly one BlindMerge comment per PR, however many pushes).
export async function postOrUpdateSummaryComment(prNumber, body, options = {}) {
    const { repo, token, fetchImpl } = context(options);
    const existing = await findSummaryComment(prNumber, options);
    if (existing) {
        const updated = await request(fetchImpl, token, "PATCH", `/repos/${repo}/issues/comments/${existing.id}`, { body });
        return { id: updated.id ?? existing.id, action: "updated" };
    }
    const created = await request(fetchImpl, token, "POST", `/repos/${repo}/issues/${prNumber}/comments`, { body });
    return { id: created.id, action: "created" };
}
