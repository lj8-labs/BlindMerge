// Vercel function: POST /api/webhook
// Receives the BlindMerge GitHub App's webhook deliveries
// (pull_request events from every repo the app is installed
// on) and hands them to the webhook core
// (src/hosted/webhook.js), which verifies the delivery's HMAC
// signature against BLINDMERGE_WEBHOOK_SECRET before anything
// else and dispatches the PR check run. The secret is set in
// this project's env and in the app's webhook settings; it
// appears nowhere else.
//
// Signature verification needs the delivery's exact raw body,
// so this function opts out of the platform's body parsing and
// reads the request stream itself. The site address the
// delivery arrived at is passed through (the request's own
// host) so the run's summary comment can link to the PR's wall
// on this deployment.
import { handleWebhook } from "../src/hosted/webhook.js";
import { hostedErrorReason } from "../src/hosted/hosted.js";

export const config = { api: { bodyParser: false } };

async function readRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (typeof req.rawBody === "string") return Buffer.from(req.rawBody, "utf8");
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return Buffer.from(req.body, "utf8");
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function siteUrlFrom(req) {
  const headers = req.headers ?? {};
  const host = headers["x-forwarded-host"] ?? headers.host;
  if (!host) return "";
  const proto = headers["x-forwarded-proto"] ?? "https";
  return `${proto}://${host}`;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ received: false, reason: "Use POST for webhook deliveries." });
    return;
  }
  try {
    const rawBody = await readRawBody(req);
    const result = await handleWebhook({
      event: req.headers?.["x-github-event"],
      signature: req.headers?.["x-hub-signature-256"],
      rawBody,
      siteUrl: siteUrlFrom(req),
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ received: false, reason: hostedErrorReason(err) });
  }
}
