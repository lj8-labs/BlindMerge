// Vercel function: GET /api/wall?repo=owner/name&sha=<commit>
// Opens a scan's wall again from the same connection (§11 Option
// A): the results held against that repo and commit in the
// Actions artefact store, or a plain statement that none are
// held there yet.
//
// With no sha named — GET /api/wall?repo=owner/name with an
// optional installation_id — it answers the picker question
// instead: is a wall already held for this repo at its current
// commit? That is what lets the scan page offer the held wall
// when a returning visitor picks a repo they have already
// scanned, instead of only forcing a fresh scan.
//
// As in api/connect.js, an unexpected throw inside the hosted
// call (a malformed app private key is the realistic case)
// returns the plain-language reason as JSON with a 502. The
// 404 below keeps its one meaning (no wall is held for this
// repo and commit), and an error never borrows it.
import { readHeldScan, heldWallForRepo, hostedErrorReason } from "../src/hosted/hosted.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.status(405).json({ found: false, reason: "Use GET to read a wall." });
    return;
  }
  const { repo, sha } = req.query ?? {};
  if (!repo) {
    res.status(400).json({ found: false, reason: "A repo is needed to find a wall." });
    return;
  }
  try {
    if (!sha) {
      const held = await heldWallForRepo({
        repo, installationId: req.query.installation_id,
      });
      res.status(held.found ? 200 : 404).json(held);
      return;
    }
    const held = await readHeldScan(repo, sha);
    res.status(held.found ? 200 : 404).json(held);
  } catch (err) {
    res.status(502).json({ found: false, reason: hostedErrorReason(err) });
  }
}
