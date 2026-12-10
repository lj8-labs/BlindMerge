// Hosted path for BlindMerge.
//
// The shape: the front door is a
// static site on Vercel connected to this repo; scans execute on
// GitHub Actions runners; the browser never holds a token and never
// executes scanned code. This module is the testable core the thin
// Vercel functions in api/ wrap:
//
//   - connect: a repo is connected server-side under the
//     BlindMerge GitHub App's identity: a short-lived
//     installation token minted per use from the app's private
//     key (src/hosted/app-token.js), the functions hold
//     no standing token. The installation is the
//     visitor's own: they install the app on their account or
//     org, and connect lists the repos of THEIR installation
//     (src/hosted/installation.js). Our own repo connects
//     through the same path under its own installation. A
//     visitor needs no BlindMerge account and no signup: there
//     is no user record anywhere in this flow; the installation
//     ID from GitHub's install redirect is the only handle.
//   - start scan: a workflow_dispatch into this repo's
//     blindmerge-scan workflow, carrying only {repo, sha,
//     scan_id, installation_id}. The dispatch itself is made
//     under the SERVICE installation (this repo's own, the env
//     default), because the workflow lives here; the scan's
//     repo reads and the workflow's snapshot fetch run under
//     the visitor's installation, and a scan is only dispatched
//     after the installed-repo check passes for that
//     installation. The workflow runs the engine and publishes
//     the results file as a run artefact (see the scan workflow
//     at .github/workflows/blindmerge-scan.yml and
//     tools/run-hosted-scan.js).
//   - wall: the results file is read back from the artefact store.
//
// The privacy sentence says scan
// results are held in BlindMerge against the repo and commit they
// came from, so the wall for a scan can be opened again from the
// same connection. The mechanism that makes that sentence true is
// here, not aspirational: every scan's ID is derived from its repo
// and commit (scanIdFor), the workflow uploads its results file as
// a GitHub Actions artefact under that ID, artefacts are held by
// GitHub against this repo's workflow runs, and readHeldScan finds
// the artefact by name and returns the recorded wall for exactly
// that repo+commit to any later request arriving through the same
// hosted connection — no session, no signup, nothing held in this
// process's memory. The sentence claims no retention period and
// none is promised here either: artefact retention is the repo's
// Actions setting, a hookup step the deployment notes name.
//
// All network access goes through an injectable fetch so tests run
// with no network, in the same style as src/connect/connect.js.
import { connectRepo, DEMONSTRATION_REPO } from "../connect/connect.js";
import { unzipTextFiles } from "./zip.js";
import { summariseScan } from "./metrics.js";
import { mintInstallationToken, NOT_CONFIGURED_REASON, BLINDMERGE_INSTALLATION_ID, } from "./app-token.js";
import { parseInstallationId, listInstallationRepos, notInstalledReason, NO_INSTALLATION_REASON, } from "./installation.js";
export const SERVICE_REPO = "lj8-labs/BlindMerge";
export const SCAN_WORKFLOW_FILE = "blindmerge-scan.yml";
export const RESULTS_FILENAME = "scan-results.json";
const API_BASE = "https://api.github.com";
// The privacy sentence, verbatim from the approved wording
// pack (§11). The FAQ page renders this same string.
export const PRIVACY_SENTENCE_A = "Scan results are held in BlindMerge against the repo and commit they came from, " +
    "so the wall for a scan can be opened again from the same connection. " +
    "Your repo itself is never copied into BlindMerge as a place your code is edited " +
    "or stored for editing.";
// The scan ID is a pure function of repo + commit: the same repo
// at the same commit always names the same held wall, which is
// what "held against the repo and commit" means mechanically.
export function scanIdFor(repo, sha) {
    const slug = String(repo).toLowerCase().replace(/[^a-z0-9]+/g, "-");
    return `scan-${slug}-${String(sha).toLowerCase()}`;
}
export function artefactNameFor(scanId) {
    return `blindmerge-${scanId}`;
}
// The results record the workflow publishes (tools/run-hosted-scan.js
// writes exactly this shape): the scan result itself, plus the
// holding identity — repo, commit and scan ID — recorded alongside
// it so a reader can verify the file it opened is the wall it asked
// for, not merely a file with a matching name.
//
// The record also carries the scan's launch-readiness metrics:
// a counts-only summary derived by
// src/hosted/metrics.js, plus the runner's start stamp when the
// caller supplies one, so the time to this completed scan is
// arithmetic on the record itself. The metrics ride inside the
// record the artefact store already holds — no second store.
export function resultsRecord(scan, completedAt, options = {}) {
    const startedAt = options.startedAt ?? null;
    let durationMs = options.durationMs ?? null;
    if (durationMs === null && startedAt) {
        const elapsed = Date.parse(completedAt) - Date.parse(startedAt);
        if (Number.isFinite(elapsed) && elapsed >= 0)
            durationMs = elapsed;
    }
    return {
        scanId: scanIdFor(scan.repo, scan.sha),
        repo: scan.repo,
        sha: scan.sha,
        ...(startedAt ? { startedAt } : {}),
        completedAt,
        metrics: summariseScan(scan, { durationMs }),
        scan,
    };
}
// ---------------------------------------------------------------------------
// The hosted identity — minted per use from the BlindMerge app
// ---------------------------------------------------------------------------
// Resolve the GitHub token for one hosted call. The hosted
// functions hold no standing token: the token is a short-lived
// installation token minted per use from the dedicated
// BlindMerge GitHub App (src/hosted/app-token.js, App ID from
// the env contract there, the private key from
// BLINDMERGE_APP_PRIVATE_KEY in the function's environment
// only). Two injection seams exist for tests and tools, in the
// style of the rest of this module: options.token supplies a
// token directly, and options.tokenProvider supplies one
// (sync or async, returning a token string or a mint result).
// Production calls pass neither and mint. When the app identity
// is not configured, this returns { token: null, reason } with
// the plain-language not-configured state — there is no
// fallback to any other identity, by design.
//
// Which installation the token is FOR depends on the call:
// options.installationId names the visitor's
// installation and is used for that visitor's repo reads. The
// service calls (the workflow dispatch and the artefact store,
// which both live in SERVICE_REPO) resolve through
// resolveServiceToken, which always mints for the service
// installation (the env default) and never for a visitor's.
async function resolveHostedToken(options = {}) {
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
        ...(options.installationId ? { installationId: options.installationId } : {}),
    });
    if (!minted.configured)
        return { token: null, reason: minted.reason };
    return { token: minted.token };
}
// The service installation's token: the installation on
// SERVICE_REPO itself (ours). Used only for calls against
// SERVICE_REPO: dispatching the scan workflow and reading the
// artefact store the held walls live in. The explicit token and
// tokenProvider seams pass straight through, as in
// resolveHostedToken; an installationId in options is ignored
// here on purpose, so a visitor's installation can never be
// used against the service repo by accident.
async function resolveServiceToken(options = {}) {
    const { installationId, ...rest } = options;
    return resolveHostedToken(rest);
}
// The plain-language reason for an unexpected failure inside a
// hosted call, for the thin api/ wrappers to return as JSON.
// The hosted code's own error messages are written to be safe
// to surface: they name the problem and the fix and carry no
// key material and no token (see src/hosted/app-token.js). An
// error with no usable message gets a plain fallback instead,
// so a caller never sees an empty reason or a stack trace.
export function hostedErrorReason(err) {
    if (err && typeof err.message === "string" && err.message.trim()) {
        return err.message;
    }
    return "The hosted service hit an unexpected problem. " +
        "Nothing was scanned and nothing was changed.";
}
// Scans started, counted at the dispatch source: every
// successful startHostedScan dispatch creates exactly one run of
// the scan workflow, so the workflow-runs total is the started
// count. Caveat for whoever reads the number: a manual re-run of
// an existing scan run counts here too, so this is workflow runs,
// not distinct dispatches — it can overstate scans started,
// never understate them. Returns null when the app identity is
// not configured — an uncountable started count is reported as
// null, never estimated from completed records.
export async function countScanStarts(options = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const { token } = await resolveServiceToken(options);
    if (!token)
        return null;
    const data = await getJson(fetchImpl, token, `${API_BASE}/repos/${SERVICE_REPO}/actions/workflows/${SCAN_WORKFLOW_FILE}/runs?per_page=1`);
    return typeof data.total_count === "number" ? data.total_count : null;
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
// ---------------------------------------------------------------------------
// Connect — no signup, no visitor account
// ---------------------------------------------------------------------------
// Connect under the hosted identity. Two shapes:
//
//   hostedConnect({ installationId }): the visitor path:
//   the installation is the visitor's own. A token
//   is minted for THAT installation and its repository list is
//   read back from GitHub; the result carries the list, which
//   is what the scan page's repo picker renders. The visitor
//   supplies no account and no token: the installation ID from
//   GitHub's install redirect is the whole handle.
//
//   hostedConnect(), the original path: our own repo under
//   the service installation, unchanged, and the regression
//   case for the visitor path.
export async function hostedConnect(request = {}, options = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const installationId = parseInstallationId(request.installationId);
    if (request.installationId !== undefined && request.installationId !== null && !installationId) {
        return { connected: false, reason: NO_INSTALLATION_REASON };
    }
    if (installationId) {
        const listed = await listInstallationRepos(installationId, options);
        if (!listed.ok)
            return { connected: false, reason: listed.reason };
        return {
            connected: true,
            installationId,
            repos: listed.repos,
        };
    }
    const { token, reason } = await resolveServiceToken(options);
    if (!token) {
        return { connected: false, reason: reason ?? NOT_CONFIGURED_REASON };
    }
    return connectRepo(DEMONSTRATION_REPO, { token, fetchImpl });
}
// ---------------------------------------------------------------------------
// Start a scan — dispatch only; execution happens on Actions
// ---------------------------------------------------------------------------
// Validate and dispatch a scan. The repo must belong to the
// connection's installation (the installed-repo check): with an installation named in the request, that is the
// visitor's installation and its repository list is read back
// from GitHub before anything is dispatched; with none named,
// the only repo in scope is our own, under the service
// installation it has always used. Anything else is refused in
// plain language before any dispatch. No caller identity is
// accepted or required: there is no signup to check
// against.
export async function startHostedScan(request = {}, options = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const repo = request.repo ?? DEMONSTRATION_REPO;
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
        return {
            started: false,
            reason: `${repo} does not look like a repo: a repo is named as owner/name. ` +
                "Nothing was scanned and nothing was changed.",
        };
    }
    if (request.sha && !/^[0-9a-f]{7,40}$/i.test(String(request.sha))) {
        return {
            started: false,
            reason: `${request.sha} does not look like a commit: a scan needs a commit ` +
                "SHA (7 to 40 hex characters). Nothing was scanned and nothing was changed.",
        };
    }
    // The installation this connection runs under: the visitor's
    // when one is named, otherwise the service installation (our
    // own repo's). A named installation that is not an
    // installation ID at all is refused before any call.
    const namedInstallation = request.installationId !== undefined && request.installationId !== null;
    const installationId = namedInstallation
        ? parseInstallationId(request.installationId)
        : BLINDMERGE_INSTALLATION_ID;
    if (namedInstallation && !installationId) {
        return { started: false, reason: NO_INSTALLATION_REASON };
    }
    // The installed-repo check, and the token for this repo's
    // reads. For a visitor installation the repository list is
    // read back from GitHub with a token minted for that
    // installation, and the repo must be in it. For the service
    // installation the check is the one repo it covers.
    let repoToken;
    let installedNames;
    if (namedInstallation) {
        const listed = await listInstallationRepos(installationId, options);
        if (!listed.ok)
            return { started: false, reason: listed.reason };
        installedNames = listed.repos.map((r) => r.fullName);
        if (!installedNames.includes(repo)) {
            return { started: false, reason: notInstalledReason(repo) };
        }
        repoToken = listed.token;
    }
    else {
        if (repo !== DEMONSTRATION_REPO) {
            return {
                started: false,
                reason: notInstalledReason(repo),
            };
        }
        installedNames = [DEMONSTRATION_REPO];
    }
    // Resolve the commit the scan will be held against: the caller
    // may name one; otherwise the repo's current HEAD, read under
    // the repo's own installation token.
    let sha = request.sha ?? null;
    if (!sha) {
        if (!repoToken) {
            const resolved = await resolveServiceToken(options);
            if (!resolved.token) {
                return { started: false, reason: resolved.reason ?? NOT_CONFIGURED_REASON };
            }
            repoToken = resolved.token;
        }
        const connection = await connectRepo(repo, {
            token: repoToken,
            fetchImpl,
            installedRepos: installedNames,
        });
        if (!connection.connected) {
            return { started: false, reason: connection.reason };
        }
        sha = connection.headSha;
    }
    const scanId = scanIdFor(repo, sha);
    // The dispatch and the held-wall store both live in
    // SERVICE_REPO, so they run under the service installation's
    // token, minted separately from the repo token above, per
    // use, and never the visitor's (a visitor's installation has
    // no access to this repo at all).
    const service = await resolveServiceToken(repoToken && !namedInstallation ? { ...options, token: repoToken } : options);
    if (!service.token) {
        return { started: false, reason: service.reason ?? NOT_CONFIGURED_REASON };
    }
    const serviceToken = service.token;
    // A wall already held for this repo and commit is the finished
    // scan: serve it instead of dispatching the same scan again.
    // The check costs one artefact lookup and saves a whole
    // Actions run (minutes are the scarce resource),
    // and the caller's first status poll finds the wall complete.
    // alreadyHeld says plainly that nothing new was dispatched.
    const held = await readHeldScan(repo, sha, { ...options, token: serviceToken, fetchImpl });
    if (held.found) {
        return { started: true, repo, sha, scanId, installationId, alreadyHeld: true };
    }
    const response = await fetchImpl(`${API_BASE}/repos/${SERVICE_REPO}/actions/workflows/${SCAN_WORKFLOW_FILE}/dispatches`, {
        method: "POST",
        headers: { ...headers(serviceToken), "Content-Type": "application/json" },
        body: JSON.stringify({
            ref: "main",
            inputs: { repo, sha, scan_id: scanId, installation_id: installationId },
        }),
    });
    if (!response.ok) {
        return {
            started: false,
            reason: `The scan could not be started: GitHub replied with status ${response.status}. ` +
                "Nothing was scanned and nothing was changed.",
        };
    }
    return { started: true, repo, sha, scanId, installationId };
}
// ---------------------------------------------------------------------------
// Read a held wall back — the §11-A behaviour
// ---------------------------------------------------------------------------
// Find the artefact holding one scan's results, by its derived
// name, in this repo's Actions artefact store.
export async function findScanArtefact(scanId, options = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const { token } = await resolveServiceToken(options);
    if (!token)
        return null;
    const wanted = artefactNameFor(scanId);
    let page = 1;
    // Artefacts are listed newest first; a scan's artefact is found
    // by exact name. Paging is bounded so a long history cannot make
    // one wall read unbounded.
    while (page <= 10) {
        const data = await getJson(fetchImpl, token, `${API_BASE}/repos/${SERVICE_REPO}/actions/artifacts?per_page=100&page=${page}`);
        const list = data.artifacts ?? [];
        const found = list.find((a) => a.name === wanted && !a.expired);
        if (found)
            return found;
        if (list.length < 100)
            return null;
        page += 1;
    }
    return null;
}
// Open the wall for a scan again, from the same connection: given
// repo + commit, derive the scan ID, find its artefact, download
// it, and return the recorded results — verifying on the way in
// that the record inside names the same repo and commit, so a
// wall is only ever shown for the scan it belongs to.
// Returns { found: true, record } or { found: false, reason }.
export async function readHeldScan(repo, sha, options = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    // Held walls live in the service repo's artefact store, so
    // they are always read under the service installation: a
    // wall reopens from its link alone, with no installation
    // named, exactly as section 11 Option A describes.
    const resolved = await resolveServiceToken(options);
    const token = resolved.token;
    if (!token) {
        return { found: false, reason: resolved.reason ?? NOT_CONFIGURED_REASON };
    }
    const scanId = scanIdFor(repo, sha);
    const artefact = await findScanArtefact(scanId, { fetchImpl, token });
    if (!artefact) {
        return {
            found: false,
            scanId,
            reason: "No scan results are held for this repo at this commit yet. " +
                "Start the scan and the wall will be held here when it finishes.",
        };
    }
    const response = await fetchImpl(`${API_BASE}/repos/${SERVICE_REPO}/actions/artifacts/${artefact.id}/zip`, { method: "GET", headers: headers(token) });
    if (!response.ok) {
        return {
            found: false,
            scanId,
            reason: `The held results could not be read: GitHub replied with status ${response.status}.`,
        };
    }
    let record;
    try {
        const files = unzipTextFiles(await response.arrayBuffer());
        const text = files.get(RESULTS_FILENAME);
        if (!text) {
            return {
                found: false,
                scanId,
                reason: "The held artefact for this scan does not contain a results file.",
            };
        }
        record = JSON.parse(text);
    }
    catch {
        return {
            found: false,
            scanId,
            reason: "The held results could not be read: the held artefact for this scan " +
                "appears to be damaged. Nothing was changed.",
        };
    }
    if (record.repo !== repo || record.sha !== sha || record.scanId !== scanId) {
        return {
            found: false,
            scanId,
            reason: "The held results do not name this repo and commit, so they are not shown.",
        };
    }
    return { found: true, record };
}
// Look up the held wall for a repo's current commit, without
// naming a commit: the picker offer. A returning visitor picks
// a repo they have already scanned; this resolves that repo's
// current HEAD under the connection's installation (the same
// installed-repo check startHostedScan applies), then asks the
// held-wall store whether a wall is held for that repo and
// commit. Returns { found: true, repo, sha, scanId, completedAt }
// when one is held, or { found: false, repo, sha?, scanId?,
// reason } in plain language when none is, when the repo is not
// on this connection, or when its HEAD cannot be read. Nothing
// is dispatched and nothing is scanned by this lookup.
export async function heldWallForRepo(request = {}, options = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const repo = request.repo;
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
        return {
            found: false,
            reason: `${repo} does not look like a repo: a repo is named as owner/name. ` +
                "Nothing was scanned and nothing was changed.",
        };
    }
    const namedInstallation = request.installationId !== undefined && request.installationId !== null;
    const installationId = namedInstallation
        ? parseInstallationId(request.installationId)
        : BLINDMERGE_INSTALLATION_ID;
    if (namedInstallation && !installationId) {
        return { found: false, repo, reason: NO_INSTALLATION_REASON };
    }
    let repoToken;
    let installedNames;
    if (namedInstallation) {
        const listed = await listInstallationRepos(installationId, options);
        if (!listed.ok)
            return { found: false, repo, reason: listed.reason };
        installedNames = listed.repos.map((r) => r.fullName);
        if (!installedNames.includes(repo)) {
            return { found: false, repo, reason: notInstalledReason(repo) };
        }
        repoToken = listed.token;
    }
    else {
        if (repo !== DEMONSTRATION_REPO) {
            return { found: false, repo, reason: notInstalledReason(repo) };
        }
        installedNames = [DEMONSTRATION_REPO];
    }
    if (!repoToken) {
        const resolved = await resolveServiceToken(options);
        if (!resolved.token) {
            return { found: false, repo, reason: resolved.reason ?? NOT_CONFIGURED_REASON };
        }
        repoToken = resolved.token;
    }
    const connection = await connectRepo(repo, {
        token: repoToken,
        fetchImpl,
        installedRepos: installedNames,
    });
    if (!connection.connected) {
        return { found: false, repo, reason: connection.reason };
    }
    const sha = connection.headSha;
    // Held walls are read under the service installation, never
    // the visitor's, so a token seam scoped to the visitor's
    // installation must not be passed on to that read.
    const heldOptions = namedInstallation
        ? { ...options, token: undefined, tokenProvider: undefined }
        : { ...options, token: repoToken };
    const held = await readHeldScan(repo, sha, heldOptions);
    if (!held.found) {
        return { found: false, repo, sha, scanId: held.scanId ?? scanIdFor(repo, sha), reason: held.reason };
    }
    return {
        found: true,
        repo,
        sha,
        scanId: held.record.scanId,
        completedAt: held.record.completedAt ?? null,
    };
}
// Scan status for the waiting page: a scan is complete exactly
// when its held wall exists — the artefact is the record.
export async function hostedScanStatus(repo, sha, options = {}) {
    const held = await readHeldScan(repo, sha, options);
    if (held.found)
        return { state: "complete", record: held.record };
    return { state: "queued", scanId: held.scanId ?? scanIdFor(repo, sha), reason: held.reason };
}
