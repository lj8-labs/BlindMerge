// Vercel function: POST /api/connect
// Connects under the BlindMerge GitHub App's identity: a
// short-lived installation token minted per use from the app
// private key in this function's environment
// (BLINDMERGE_APP_PRIVATE_KEY: see src/hosted/app-token.js for
// the full env contract). Since card 114 the installation is
// the visitor's own: the request body names the installation
// GitHub's install flow sent them back with
// ({ installation_id }), and the reply carries that
// installation's repo list for the picker. With no installation
// named, the reply is the original connection to our own repo.
// The visitor sends no account and no token; the free tier has
// no signup.
//
// Every outcome is JSON with a plain-language reason, including
// an unexpected throw inside the hosted call (the realistic
// case is a malformed app private key pasted at deployment):
// the catch below returns that reason with the same 502 the
// clean failure paths use, instead of an unhandled throw
// becoming a generic platform 500 whose reason is visible
// only in the platform's logs. A missing key is not a throw:
// it already returns the not-configured reason, unchanged.
import { hostedConnect, hostedErrorReason } from "../src/hosted/hosted.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ connected: false, reason: "Use POST to connect." });
    return;
  }
  try {
    const body = typeof req.body === "object" && req.body !== null ? req.body : {};
    const result = await hostedConnect({ installationId: body.installation_id });
    res.status(result.connected ? 200 : 502).json(result);
  } catch (err) {
    res.status(502).json({ connected: false, reason: hostedErrorReason(err) });
  }
}
