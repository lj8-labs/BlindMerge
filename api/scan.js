// Vercel functions: POST /api/scan starts a scan (a workflow
// dispatch into GitHub Actions; execution never happens here);
// GET /api/scan?repo=owner/name&sha=<commit> reports the scan's
// state, which is "complete" exactly when its held wall exists.
//
// As in api/connect.js, an unexpected throw inside a hosted
// call (a malformed app private key is the realistic case)
// returns the plain-language reason as JSON with a 502,
// instead of an unhandled throw becoming a generic platform
// 500. The clean failure paths already return reasons and are
// unchanged.
import { startHostedScan, hostedScanStatus, hostedErrorReason } from "../src/hosted/hosted.js";

export default async function handler(req, res) {
  if (req.method === "POST") {
    const body = typeof req.body === "object" && req.body !== null ? req.body : {};
    try {
      const result = await startHostedScan({
        repo: body.repo, sha: body.sha, installationId: body.installation_id,
      });
      res.status(result.started ? 202 : 502).json(result);
    } catch (err) {
      res.status(502).json({ started: false, reason: hostedErrorReason(err) });
    }
    return;
  }
  if (req.method === "GET") {
    const { repo, sha } = req.query ?? {};
    if (!repo || !sha) {
      res.status(400).json({ state: "unknown", reason: "A repo and a commit are needed to find a scan." });
      return;
    }
    try {
      const status = await hostedScanStatus(repo, sha);
      res.status(200).json(status);
    } catch (err) {
      res.status(502).json({ state: "unknown", reason: hostedErrorReason(err) });
    }
    return;
  }
  res.status(405).json({ started: false, reason: "Use POST to start a scan, GET for its state." });
}
