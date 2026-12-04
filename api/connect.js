// Vercel function: POST /api/connect
// Connects the v1 boundary repo under the BlindMerge GitHub
// App's identity: a short-lived installation token minted per
// use from the app private key in this function's environment
// (BLINDMERGE_APP_PRIVATE_KEY — see src/hosted/app-token.js for
// the full env contract). The visitor sends no account, no
// token and no form — the free tier has no signup.
import { hostedConnect } from "../src/hosted/hosted.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ connected: false, reason: "Use POST to connect." });
    return;
  }
  const result = await hostedConnect();
  res.status(result.connected ? 200 : 502).json(result);
}
