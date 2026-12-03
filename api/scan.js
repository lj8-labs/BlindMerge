// Vercel functions: POST /api/scan starts a scan (a workflow
// dispatch into GitHub Actions — execution never happens here);
// GET /api/scan?repo=owner/name&sha=<commit> reports the scan's
// state, which is "complete" exactly when its held wall exists.
import { startHostedScan, hostedScanStatus } from "../src/hosted/hosted.js";

export default async function handler(req, res) {
  if (req.method === "POST") {
    const body = typeof req.body === "object" && req.body !== null ? req.body : {};
    const result = await startHostedScan({ repo: body.repo, sha: body.sha });
    res.status(result.started ? 202 : 502).json(result);
    return;
  }
  if (req.method === "GET") {
    const { repo, sha } = req.query ?? {};
    if (!repo || !sha) {
      res.status(400).json({ state: "unknown", reason: "A repo and a commit are needed to find a scan." });
      return;
    }
    const status = await hostedScanStatus(repo, sha);
    res.status(200).json(status);
    return;
  }
  res.status(405).json({ started: false, reason: "Use POST to start a scan, GET for its state." });
}
