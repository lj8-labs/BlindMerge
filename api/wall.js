// Vercel function: GET /api/wall?repo=owner/name&sha=<commit>
// Opens a scan's wall again from the same connection (§11 Option
// A): the results held against that repo and commit in the
// Actions artefact store, or a plain statement that none are
// held there yet.
import { readHeldScan } from "../src/hosted/hosted.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.status(405).json({ found: false, reason: "Use GET to read a wall." });
    return;
  }
  const { repo, sha } = req.query ?? {};
  if (!repo || !sha) {
    res.status(400).json({ found: false, reason: "A repo and a commit are needed to find a wall." });
    return;
  }
  const held = await readHeldScan(repo, sha);
  res.status(held.found ? 200 : 404).json(held);
}
