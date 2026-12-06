// Vercel function: POST /api/connect
// Connects the v1 boundary repo under the BlindMerge GitHub
// App's identity: a short-lived installation token minted per
// use from the app private key in this function's environment
// (BLINDMERGE_APP_PRIVATE_KEY: see src/hosted/app-token.js for
// the full env contract). The visitor sends no account, no
// token and no form; the free tier has no signup.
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
    const result = await hostedConnect();
    res.status(result.connected ? 200 : 502).json(result);
  } catch (err) {
    res.status(502).json({ connected: false, reason: hostedErrorReason(err) });
  }
}
