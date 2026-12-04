# BlindMerge

Connect a repo and BlindMerge scans its JavaScript, finds the pure functions, and tests what each one quietly assumes — empty lists, nulls, negative numbers, inputs it never expected — until the weak spots show up on the wall, one by one.

BlindMerge never claims your code is "proven" or "correct". It only ever reports that your code was **tested against N inputs**, and how many of its assumptions held.

## What it does

AI-written code usually works on the inputs its author had in mind. The risk is everything else: the empty array, the `null`, the negative number, the string where a number was expected. BlindMerge surfaces those hidden assumptions before your users do:

1. **Extract** — it reads each pure function in the repo and works out what the code quietly assumes about its inputs.
2. **Generate** — for each assumption, it builds a battery of edge-case inputs designed to break it.
3. **Run** — each function is executed against those inputs in a sandbox, never in your environment.
4. **Show** — the results land on a wall of input→output pairs: green where an assumption held, red where it broke, with a suggested one-line guard you can add yourself.

## How it works

BlindMerge has two surfaces, sharing one engine:

- **Repo scan (the free tier)** — connect a repo and get a full first scan with no signup: every pure function found, tested, and reported on the wall. Bounds for a scan are 200 functions across 1,000 files.
- **PR integration** — on a pull request, BlindMerge checks the functions the PR changed and posts one check run and one summary comment: PASS where the assumptions held, FAIL where one broke, NO VERDICT where a function could not be tested (for example, it is not a pure function). The check is informational — it is not a required check.

Scan results are held against the repo and commit they came from, so the wall for a scan can be opened again later from the same connection.

## Requirements

- **Node.js 18 or newer** (see `engines` in `package.json`).
- **Git**, to clone the repo.
- No other dependencies: BlindMerge has **zero npm dependencies**. There is nothing to `npm install`.

## Setup

```bash
git clone https://github.com/lj8-labs/BlindMerge.git
cd BlindMerge
node --version   # should print v18 or newer
```

That is the whole setup for running the engine and the tests locally. (The repo is currently private, so cloning asks you to sign in as a member of the lj8-labs organisation.)

## Running a scan locally

Scan any local JavaScript tree — a checkout, a fixture, a folder of code:

```bash
node tools/run-scan.js <dir>
```

This prints the scan accounting and one summary line per function: how many inputs it was tested against and how many of its assumptions held. Options:

```bash
node tools/run-scan.js <dir> --cap N             # cap inputs generated per function
node tools/run-scan.js <dir> --max-functions N   # cap functions scanned
```

Other tools in `tools/`:

| Command | What it does |
| --- | --- |
| `node tools/run-pr-check.js <pr-number> [--dry-run]` | Run the PR check end-to-end against a PR in this repo and post its check run and summary comment. Needs `BLINDMERGE_GITHUB_TOKEN` set (see the tool's header). `--dry-run` prints the outcome and the comment it would post, without writing anything. |
| `node tools/run-hosted-scan.js --root <dir> --repo <owner/name> --sha <commit> --out <file>` | Run one hosted scan over a repo snapshot and write the held results record. This is what the GitHub Actions scan workflow runs. |
| `node tools/metrics-report.js <record.json> [...]` | Aggregate held scan records into the launch-readiness metrics readout (counts and rates only — no scan contents). `--api` reads the records back from the Actions artefact store instead. |
| `node tools/score-extractor.js <functions.js> [claims-out.json]` | Run the assumption extractor over a module and emit its claims as JSON. |
| `node tools/verify-discovery.js <corpus-version-dir>` | Check function discovery against a scan corpus's ground truth. |

## Running the tests

```bash
npm test
```

The suite runs on Node's built-in test runner (`node --test`) — no test framework to install. Test files live in `test/`, one per engine area (`runner`, `extractor`, `battery`, `discovery`, `connect`, `scan`, `guard`, `wall`, `pr`, `hosted`, `metrics`, `app-token`).

## Repository structure

```text
index.html                  Landing page for the hosted free tier
scan.html                   Hosted scan page (connect a repo, watch the wall)
api/                        Vercel serverless functions (connect, scan, wall)
src/
  discovery/                Walk a repo tree and find the pure functions
  extractor/                Extract what each function assumes about its inputs
  battery/                  Generate the edge-case input battery per assumption
  runner/                   Sandboxed execution of functions against inputs
  scan/                     Scan orchestration and accounting
  guard/                    Suggest a one-line guard for a broken assumption
  wall/                     Render results as the input→output wall
  connect/                  Repo connection for the local/PR flows
  pr/                       PR integration: changed functions, check, comment
  hosted/                   Hosted free-tier core: scan dispatch, held walls,
                            metrics, and the GitHub App token minting
tools/                      Command-line entry points (see above)
test/                       Test suite (node --test)
blindmerge-scan.workflow.yml  The scan workflow, staged at the repo root; it
                            moves into .github/workflows/ when the builder
                            app holds the Workflows permission
vercel.json                 Vercel config (clean URLs, no build command)
```

## The hosted free tier

The free tier is a landing page with the tool behind it, hosted on **Vercel** (deployed from this repo; root = repo root, no build command). Scans do not run on Vercel: the site functions dispatch a **GitHub Actions** workflow, the scan executes on an Actions runner, and the results are held as a run artefact that the site reads back to reopen the wall.

The free tier is the full first repo scan with no signup, within the bounds above. There is no paid tier yet.

## Hosted identity — the BlindMerge GitHub App

The hosted functions act as the dedicated BlindMerge GitHub App (App ID 6058513, installed on this repo only, installation 189016655) — the identity users see on PR checks and comments. The functions hold no standing token: per use, they sign a short-lived app JWT with the app's private key and exchange it for an installation access token (`src/hosted/app-token.js`), use it for that call, and let it go. Nothing is cached or stored.

Configuration is environment only. At the Vercel setup stage, set:

| Env var | Value |
| --- | --- |
| `BLINDMERGE_APP_PRIVATE_KEY` | The app's private key (PEM). Generated at the Vercel setup stage and set only in the Vercel env — never committed to this repo, never logged. There is no default. |
| `BLINDMERGE_APP_ID` | Optional override. Defaults to `6058513`. |
| `BLINDMERGE_APP_INSTALLATION_ID` | Optional override. Defaults to `189016655`. |

If the private key is not set, the hosted functions report a plain "not configured" state and do nothing — they never fall back to any other identity.

## Contributing

This repo is built by Lewie's agent team (Builder builds, Reviewer reviews) under these conventions:

- **Pull requests only.** Nothing lands on `main` except through a PR. Lewie is the final reviewer and the only person who merges.
- **PR titles are commit-message style**: imperative present tense ("Add", not "Added"), with no PR number in the title.
- **Every change runs the suite** (`npm test`) before it is opened, and Reviewer re-runs it independently.
- **Honest wording is a product rule, not a style choice**: never describe code as "proven" or "correct" — only "tested against N inputs".
- **No secrets in the repo.** Keys and tokens live in environment variables only (see the hosted identity section above); `.env` files are git-ignored.

## Licence

Private and unlicensed for now (`"license": "UNLICENSED"` in `package.json`). All rights reserved.
