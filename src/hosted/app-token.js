// GitHub App token minting for the hosted BlindMerge functions.
//
// Token custody: the dedicated
// BlindMerge GitHub App is the product's own identity — what
// users see on PR checks and comments, and what they install.
// The hosted site functions hold no standing GitHub token at
// all. Instead, per use, they:
//
//   1. sign a short-lived GitHub App JWT (RS256) with the app's
//      private key — iss = the App ID, iat backdated 60 seconds
//      for clock drift, exp 9 minutes out (GitHub caps App JWTs
//      at 10 minutes);
//   2. exchange it at POST /app/installations/{id}/access_tokens
//      for an installation access token for the installation the
//      call names. That is usually the visitor's
//      own installation (they installed the app on their repos);
//      the default below is the service installation, on
//      lj8-labs/BlindMerge, which the dispatch and artefact
//      calls run under. Callers name an installation per use;
//      the default is never used for a visitor's repo reads.
//   3. use that installation token for the GitHub call at hand,
//      then let it go. Tokens are minted per use: nothing is
//      cached to disk, nothing is stored, and a token is never
//      logged or included in an error.
//
// Env-var contract (set these in the Vercel project's env —
// the private key is generated at the Vercel setup stage and
// goes straight into Vercel env, never into this repo, a log,
// or a chat):
//
//   BLINDMERGE_APP_ID               the BlindMerge app's ID.
//                                   Defaults to the app's real
//                                   ID below; override only to
//                                   point at a different app.
//   BLINDMERGE_APP_INSTALLATION_ID  the installation to mint
//                                   for. Defaults to the real
//                                   installation below (on
//                                   lj8-labs/BlindMerge only).
//   BLINDMERGE_APP_PRIVATE_KEY      the app's private key, PEM
//                                   format. NO default. Literal
//                                   "\n" sequences are accepted
//                                   and converted to newlines,
//                                   because env stores often
//                                   hold a PEM on one line.
//
// If the private key is not configured, minting reports a clean
// "not configured" result and the hosted functions fail with
// that state in plain language — they never fall back to any
// other identity. There is deliberately no code path here that
// reads a standing token from the environment.
//
// All network access goes through an injectable fetch so tests
// run with no network, in the same style as the rest of the
// hosted code.
import { createSign } from "node:crypto";
export const BLINDMERGE_APP_ID = "6058513";
export const BLINDMERGE_INSTALLATION_ID = "189016655";
export const ENV_APP_ID = "BLINDMERGE_APP_ID";
export const ENV_INSTALLATION_ID = "BLINDMERGE_APP_INSTALLATION_ID";
export const ENV_PRIVATE_KEY = "BLINDMERGE_APP_PRIVATE_KEY";
const API_BASE = "https://api.github.com";
function base64url(data) {
    return Buffer.from(data).toString("base64url");
}
// The private key as configured, with literal "\n" sequences
// (how a PEM commonly survives a one-line env value) restored
// to real newlines. Returns null when nothing usable is set.
export function normalisePrivateKey(raw) {
    if (typeof raw !== "string")
        return null;
    const key = raw.includes("\\n") ? raw.replace(/\\n/g, "\n") : raw;
    return key.trim() ? key : null;
}
// Read the app configuration from the environment (or from an
// explicit env-shaped object, which is how tests inject it).
// The private key has no default and is never returned by any
// diagnostic: appConfigStatus reports only whether it is set.
export function appConfig(env = process.env) {
    return {
        appId: env[ENV_APP_ID] ?? BLINDMERGE_APP_ID,
        installationId: env[ENV_INSTALLATION_ID] ?? BLINDMERGE_INSTALLATION_ID,
        privateKey: normalisePrivateKey(env[ENV_PRIVATE_KEY]),
    };
}
export function appConfigStatus(env = process.env) {
    const config = appConfig(env);
    return {
        appId: config.appId,
        installationId: config.installationId,
        privateKeySet: Boolean(config.privateKey),
    };
}
// The plain-language state every hosted function reports when
// the app identity is not configured. Names the missing piece
// and the env var that fixes it — never the key material.
export const NOT_CONFIGURED_REASON = "The hosted service's BlindMerge GitHub App identity is not configured yet: " +
    `no app private key is set (${ENV_PRIVATE_KEY}), so no token can be minted. ` +
    "Nothing was scanned and nothing was changed.";
// Create the GitHub App JWT for one minting exchange. Pure
// given (appId, privateKey, nowSeconds) so tests can verify the
// claims and the signature against a throwaway key. The JWT is
// a credential while it lives: callers must not log it.
export function createAppJwt(appId, privateKey, nowSeconds = Math.floor(Date.now() / 1000)) {
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(JSON.stringify({
        iat: nowSeconds - 60,
        exp: nowSeconds + 540,
        iss: String(appId),
    }));
    const unsigned = `${header}.${payload}`;
    const signer = createSign("RSA-SHA256");
    signer.update(unsigned);
    signer.end();
    const signature = signer.sign(privateKey).toString("base64url");
    return `${unsigned}.${signature}`;
}
// Mint one short-lived installation access token for the
// BlindMerge app installation.
//
// Options: { fetchImpl, env, appId, installationId, privateKey,
// nowSeconds } — the explicit fields exist so tests can inject a
// throwaway key; production callers pass nothing and the values
// come from the environment contract above.
//
// Returns { configured: true, token, expiresAt } on success, or
// { configured: false, reason } when the app identity is not
// configured — a clean state, not a throw, and never a fallback
// to another identity. A failed exchange or an unusable key
// throws an error whose message carries no key material and no
// JWT, so it is safe to surface the message's status only.
export async function mintInstallationToken(options = {}) {
    const env = options.env ?? process.env;
    const fromEnv = appConfig(env);
    const appId = options.appId ?? fromEnv.appId;
    const installationId = options.installationId ?? fromEnv.installationId;
    const privateKey = options.privateKey !== undefined
        ? normalisePrivateKey(options.privateKey)
        : fromEnv.privateKey;
    if (!privateKey) {
        return { configured: false, reason: NOT_CONFIGURED_REASON };
    }
    let jwt;
    try {
        jwt = createAppJwt(appId, privateKey, options.nowSeconds);
    }
    catch {
        throw new Error(`The configured ${ENV_PRIVATE_KEY} could not sign the app token request: ` +
            "check it is the BlindMerge app's private key in PEM format.");
    }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const response = await fetchImpl(`${API_BASE}/app/installations/${installationId}/access_tokens`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    });
    if (!response.ok) {
        throw Object.assign(new Error(`GitHub replied with status ${response.status} to the app token request`), { status: response.status });
    }
    const data = await response.json();
    if (!data?.token) {
        throw new Error("GitHub's app token reply carried no token");
    }
    return { configured: true, token: data.token, expiresAt: data.expires_at ?? null };
}
