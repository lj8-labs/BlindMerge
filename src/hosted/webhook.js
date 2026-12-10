// The BlindMerge app's webhook core.
//
// GitHub delivers pull_request events for every repo the
// BlindMerge app is installed on to the deployed endpoint
// (api/webhook.js, a thin wrapper over this module). A delivery
// is acted on only after its HMAC signature verifies against
// the webhook secret in the function's environment
// (BLINDMERGE_WEBHOOK_SECRET, set in the Vercel env and in the
// app's webhook settings at deployment; it exists nowhere in
// this repo, a log, or a comment). An unsigned or badly signed
// delivery is rejected before anything else happens: the body
// is not parsed, no token is minted, and no run is dispatched.
//
// A verified pull_request delivery (opened or synchronize)
// dispatches one run of the scan workflow in the service repo,
// marked as a PR check and carrying only {repo, sha, scan_id,
// installation_id, kind, pr_number, site_url}: no tokens, no
// code. From there the run follows the architecture the scan
// path established: the fetch job mints a token for the event's
// installation, verifies the repo belongs to it, and fetches
// the PR's snapshots; the execute job holds no secrets and runs
// the check; a report job holding the app identity posts the
// check and the summary comment as blindmerge[bot]. The webhook
// itself only verifies and dispatches: it never mints for the
// event's installation, never reads the repo, and never posts
// anything. The dispatch is made under the service installation
// (the workflow lives in the service repo), the same split
// startHostedScan uses.
//
// The site_url input is the address this delivery arrived at,
// passed through so the run's summary comment can link to the
// PR's wall on the same deployment that received the event.
// It is an address, not a credential.
import { createHmac, timingSafeEqual } from "node:crypto";
import { mintInstallationToken, NOT_CONFIGURED_REASON } from "./app-token.js";
import { parseInstallationId } from "./installation.js";
import { scanIdFor, SERVICE_REPO, SCAN_WORKFLOW_FILE } from "./hosted.js";
export const ENV_WEBHOOK_SECRET = "BLINDMERGE_WEBHOOK_SECRET";
export const WEBHOOK_NOT_CONFIGURED_REASON = "The webhook secret is not configured yet: " +
    `no ${ENV_WEBHOOK_SECRET} is set, so no delivery can be verified. ` +
    "Nothing was checked and nothing was changed.";
export const SIGNATURE_REJECTED_REASON = "This delivery's signature did not verify against the webhook secret, " +
    "so it was rejected and not acted on.";
export const HANDLED_ACTIONS = Object.freeze(["opened", "synchronize"]);
const API_BASE = "https://api.github.com";
// Verify one delivery's signature: the x-hub-signature-256
// header is "sha256=" followed by the hex HMAC-SHA-256 of the
// exact raw body under the webhook secret. The comparison is
// timing-safe and the raw body is used as delivered: a parsed
// and re-serialised body would not verify, which is why the
// api wrapper reads the body unparsed.
export function verifyWebhookSignature(secret, rawBody, signatureHeader) {
    if (typeof secret !== "string" || !secret)
        return false;
    if (typeof signatureHeader !== "string")
        return false;
    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ""), "utf8");
    const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    const given = Buffer.from(signatureHeader, "utf8");
    const wanted = Buffer.from(expected, "utf8");
    if (given.length !== wanted.length)
        return false;
    return timingSafeEqual(given, wanted);
}
// The parts of a pull_request delivery a PR check dispatch
// needs, or null when the delivery does not carry them. The
// installation ID is the event's own: the installation on the
// repo the PR belongs to, which is where the check will run.
export function parsePullRequestEvent(payload) {
    const pr = payload?.pull_request;
    const repo = payload?.repository?.full_name;
    const installationId = parseInstallationId(payload?.installation?.id);
    if (!pr || typeof repo !== "string" || !installationId)
        return null;
    const prNumber = Number(pr.number ?? payload.number);
    const headSha = pr.head?.sha;
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0)
        return null;
    if (typeof headSha !== "string" || !headSha)
        return null;
    return {
        repo,
        prNumber,
        headSha,
        baseSha: pr.base?.sha ?? null,
        installationId,
    };
}
// The service installation's token for the dispatch call: the
// workflow lives in the service repo, so the dispatch runs
// under that repo's own installation, never the event's. The
// two injection seams mirror src/hosted/hosted.js: options.token
// supplies a token directly and options.tokenProvider supplies
// one; production passes neither and mints per use from the app
// private key in the environment.
async function resolveDispatchToken(options) {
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
    });
    if (!minted.configured)
        return { token: null, reason: minted.reason };
    return { token: minted.token };
}
// Handle one delivery. Input: { event, signature, rawBody,
// env, fetchImpl, token, tokenProvider, siteUrl }: event and
// signature are the delivery's headers, rawBody its exact
// unparsed body. Returns { status, body }: the status the
// endpoint answers with and the JSON body it answers with.
// Rejection happens before parsing and before any token exists.
export async function handleWebhook(input = {}) {
    const env = input.env ?? process.env;
    const secret = env[ENV_WEBHOOK_SECRET];
    if (typeof secret !== "string" || !secret) {
        return { status: 503, body: { received: false, reason: WEBHOOK_NOT_CONFIGURED_REASON } };
    }
    if (!verifyWebhookSignature(secret, input.rawBody, input.signature)) {
        return { status: 401, body: { received: false, reason: SIGNATURE_REJECTED_REASON } };
    }
    let payload;
    try {
        const text = Buffer.isBuffer(input.rawBody)
            ? input.rawBody.toString("utf8")
            : String(input.rawBody ?? "");
        payload = JSON.parse(text);
    }
    catch {
        return {
            status: 400,
            body: { received: false, reason: "The delivery's body could not be read as JSON, so it was not acted on." },
        };
    }
    if (input.event !== "pull_request") {
        return {
            status: 200,
            body: {
                received: true, acted: false,
                reason: `Only pull_request events start a PR check; this ${input.event ?? "unknown"} delivery was received and not acted on.`,
            },
        };
    }
    if (!HANDLED_ACTIONS.includes(payload.action)) {
        return {
            status: 200,
            body: {
                received: true, acted: false,
                reason: `A pull_request ${payload.action ?? "unknown"} event does not start a PR check; only opened and synchronize do.`,
            },
        };
    }
    const event = parsePullRequestEvent(payload);
    if (!event) {
        return {
            status: 400,
            body: {
                received: false,
                reason: "The delivery did not carry the pull request, repo and installation a PR check needs, so it was not acted on.",
            },
        };
    }
    const fetchImpl = input.fetchImpl ?? globalThis.fetch;
    const { token, reason } = await resolveDispatchToken({ ...input, fetchImpl });
    if (!token) {
        return { status: 502, body: { received: true, acted: false, reason: reason ?? NOT_CONFIGURED_REASON } };
    }
    const scanId = scanIdFor(event.repo, event.headSha);
    const response = await fetchImpl(`${API_BASE}/repos/${SERVICE_REPO}/actions/workflows/${SCAN_WORKFLOW_FILE}/dispatches`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify({
            ref: "main",
            inputs: {
                repo: event.repo,
                sha: event.headSha,
                scan_id: scanId,
                installation_id: event.installationId,
                kind: "pr-check",
                pr_number: String(event.prNumber),
                site_url: typeof input.siteUrl === "string" ? input.siteUrl : "",
            },
        }),
    });
    if (!response.ok) {
        return {
            status: 502,
            body: {
                received: true, acted: false,
                reason: `The PR check could not be started: GitHub replied with status ${response.status}. Nothing was checked and nothing was changed.`,
            },
        };
    }
    return {
        status: 202,
        body: { received: true, acted: true, repo: event.repo, prNumber: event.prNumber, scanId },
    };
}
