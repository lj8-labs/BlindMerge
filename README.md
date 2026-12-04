# BlindMerge

Connect a repo and BlindMerge scans its JavaScript, finds the pure functions, and tests what each one quietly assumes — empty lists, nulls, negative numbers, inputs it never expected — until the weak spots show up on the wall, one by one. The tool extracts what the code quietly assumes about its inputs, generates edge-case inputs for each assumption, runs the function against them in a sandbox, and shows the results as a wall of input→output pairs — green where an assumption held, red where it broke, with a suggested guard you can add yourself. BlindMerge never claims your code is "proven" or "correct"; it only ever reports that your code was tested against N inputs, and how many of those assumptions held.

The free tier is the full first repo scan with no signup, hosted on Vercel with scans executing on GitHub Actions (workflow staged at `blindmerge-scan.workflow.yml` for `.github/workflows/`, hosted core in `src/hosted/`). Scan results are held against the repo and commit they came from, so the wall for a scan can be opened again from the same connection.

## Hosted identity — the BlindMerge GitHub App

The hosted functions act as the dedicated BlindMerge GitHub App (App ID 6058513, installed on this repo only, installation 189016655) — the identity users see on PR checks and comments. The functions hold no standing token: per use, they sign a short-lived app JWT with the app's private key and exchange it for an installation access token (`src/hosted/app-token.js`), use it for that call, and let it go. Nothing is cached or stored.

Configuration is environment only. At the Vercel setup stage, set:

| Env var | Value |
| --- | --- |
| `BLINDMERGE_APP_PRIVATE_KEY` | The app's private key (PEM). Generated at the Vercel setup stage and set only in the Vercel env — never committed to this repo, never logged. There is no default. |
| `BLINDMERGE_APP_ID` | Optional override. Defaults to `6058513`. |
| `BLINDMERGE_APP_INSTALLATION_ID` | Optional override. Defaults to `189016655`. |

If the private key is not set, the hosted functions report a plain "not configured" state and do nothing — they never fall back to any other identity.
