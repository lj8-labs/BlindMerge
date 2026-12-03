// Vercel function: POST /api/connect
// Connects the v1 boundary repo under the server-held app-token
// identity (env BLINDMERGE_GITHUB_TOKEN). The visitor sends no
// account, no token and no form — the free tier has no signup.
import { hostedConnect } from "../src/hosted/hosted.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ connected: false, reason: "Use POST to connect." });
    return;
  }
  const result = await hostedConnect();
  res.status(result.connected ? 200 : 502).json(result);
}
