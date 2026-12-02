# Engine core — sandbox runner and proof wall (card 33)

This is the foundation the rest of the engine builds on: the extractor
(card 34) and the input battery (card 35) feed cases into this runner,
and the wall renders what comes back.

## Runner — `src/runner/`

- `sandbox.js` — the public surface.
  - `runCases(source, cases, options)` runs a list of cases against one
    function and returns `{ functionName, rejected, rejectionReason,
    rows, summary }`. Cases run in order, each in its own worker.
  - `runSingle(source, args, options)` runs one call and returns one row.
  - A case is `{ id, assumption, args, expected? }`. The `id` groups
    rows by assumption: an assumption counts as held only when every
    row with its id held. A row is held when the call returns and, where
    `expected` is supplied, the returned value matches it.
  - `options` accepts `timeoutMs` (default 1000) and `memoryLimitMb`
    (default 32). Both are hard limits: a run past either lands as a
    broke row (`timed-out` / `limit-exceeded`), never as a crashed run.
- `purity.js` — the deterministic purity screen. Fixed rules, same
  answer for the same source. Functions that use randomness, the clock,
  timers, the page, the network, code loading, output writing, dynamic
  code, or shared state outside themselves are turned away with a
  plain-language reason and are never executed. Async functions and
  shapes the runner cannot lift out are turned away the same way.
- `worker.js` — one call per worker thread, inside a fresh `vm` realm
  built from a null-prototype object. Arguments and results cross the
  boundary only as JSON text (see `serialize.js`), so evaluated code
  never touches a host object. String-built code is disabled inside
  the realm. The parent holds a hard terminate deadline on top of the
  in-realm timeout, and the worker runs under resource limits.
- `serialize.js` — tagged JSON encoding for the values plain JSON
  cannot carry (undefined, NaN, infinities, bigint), plus the display
  formatting the wall uses.

## Extractor — `src/extractor/`

- `extract.js` — the deterministic assumption extractor (card 34).
  - `extractAssumptions(source)` reads one function (the same source
    shapes the runner accepts) and returns either a list of
    assumptions or an explicit "can't test this yet" result carrying
    the purity screen's reason.
  - `extractAll(source)` does the same for every top-level function
    in a module source, in source order.
  - `toHarnessClaims(results)` flattens results into the claim shape
    the precision harness scores.
  - Each assumption entry carries: `id`, `function`, `ruleId`,
    `inputClass` (the class of input that would break it),
    `assumption` (plain language), `construct` (the code construct
    that implies it), `breakingInput` (that input class in words),
    and `caseTemplate` — the runner-case shape the input battery
    (card 35) starts from, keeping the entry's `id` and `assumption`
    text and adding concrete `args`.
  - Rules fire on constructs, never on function names, and each rule
    is guard-aware: a construct with a guard that neutralises it (a
    zero check before a division, optional chaining on a deep read,
    a comparator on a sort, a copy before an in-place operation)
    lists no assumption. Some families are contract-driven: they
    fire only when the function's doc comment describes the
    behaviour the construct falls short of (a numeric contract for
    a comparator-less `.sort()`, a stated range for a partial
    clamp), so an undocumented function only ever gets the
    code-only rules — coverage is not construct-only for those
    families. Statements that can never run, and text
    inside string literals, template text, regex literals and
    comments, are never read as constructs.
  - Scope is the runner's purity screen, reused unchanged: a
    function the screen turns away is out of scope here too.
  - `tools/score-extractor.js <functions.js> [claims-out.json]` runs
    the extractor over a module and writes harness claims, for the
    precision measurement (card 46).

## Battery — `src/battery/`

- `generate.js` — the input battery generator (card 35).
  - `generateBattery(source, options)` consumes one function's
    extractor result (or runs the extractor itself) and returns a
    capped list of runner cases: `{ functionName, testable, cap,
    total, generated, truncated, counts, cases }`. The cap and the
    count travel with the battery, and `batteryLine(battery)` states
    both in words, so they are visible wherever a proof is shown.
  - Every assumption the extractor can emit has at least one
    targeted case designed to break it, keyed by the entry's input
    class and sharing its `id`, so the runner groups the case under
    that assumption. A test reads the extractor's own class list and
    fails the build if a class ever lacks a battery builder.
  - The standard battery — empty, null, huge, unicode, negative,
    out-of-order, boundary — is applied per parameter where that
    kind of value is meaningful for the parameter's role (read from
    how the body uses it) and skipped where it is not: there is no
    negative form of a piece of text, and no out-of-order form of a
    single number.
  - Deterministic throughout: fixed probe values, fixed order
    (targeted in extractor order, then user-supplied inputs, then
    standard probes in parameter order). The default cap is 24
    cases (`BATTERY_CAP`), so a proof finishes in seconds; targeted
    cases are ordered first so the cap holds back standard probes,
    never an assumption's only breaking input.
  - `options.customInputs` is a list of argument lists supplied by
    the user; each becomes a case ordered after the targeted cases,
    unless an earlier case already runs that exact call — no call
    runs twice in one battery, so the reported count is a count of
    distinct calls.
  - Cases carry no expected values: pass/fail judgement stays with
    the runner's existing rule. Date-role parameters are supplied
    as fixed millisecond timestamps, the only date form that
    crosses the runner's serialisation intact.
  - `runBattery(source, options)` generates the battery and
    executes every case through the sandbox runner, returning
    `{ battery, result }` with the result ready for the wall.

## Guard suggester — `src/guard/`

- `suggest.js` — the guard suggester (card 36).
  - `suggestForResult(source, result, options)` reads one runner
    result and, for every assumption that did not hold, offers at
    most one guard: a single line the reader can paste at the top
    of the function body themselves, returned with the assumption
    it guards (`guardLine` renders the two as one display line).
    An assumption counts as broke when any row testing it broke,
    exactly as the runner counts held. Held assumptions and
    turned-away functions get no suggestion.
  - A guard is an early-exit check — `if (<the breaking shape is
    present>) return <a safe value>;` — plus one copy form, for the
    assumption that a call leaves the caller's list untouched. The
    safe value is the one the function's own doc contract states
    where it states one, else a per-class default. Four classes
    are offered no guard at all, with the reason recorded in the
    module: their fix is a change to the computation itself
    (padding a year, adding one to a month number, comparing month
    and day for a birthday), not an early exit. Every other input
    class the extractor can emit has a builder; a test reads the
    extractor's own class list and fails the build if a class ever
    lacks either a builder or a no-guard reason. Broke standard
    probes and user-supplied inputs get guards built from the probe
    kind and the shape of the value that broke.
  - Deterministic and rule-based throughout: the same run always
    produces the same suggestions, in the order the broke
    assumptions first appear in the result.
  - Nothing is ever written into the user's code. The module
    imports no filesystem API; `buildGuardedSource` builds the
    guarded copy as a new string in memory, the supplied source is
    never altered, and applying a guard to real code is always the
    reader's own edit.
  - `verifyGuards(source, suggestions, cases)` re-runs the
    identical cases — the very list that produced the original
    result, passed through unchanged — and each suggestion's
    verdict comes from a re-run of a copy carrying only that
    suggestion, so one guard can never be credited with a flip
    another guard caused; the combined copy (every suggestion at
    once) is still run and reported as `combinedAfter`, as
    supplementary data only. An assumption flips to held only
    when every row testing it held on its isolated re-run. A
    guard that changes nothing, a guarded copy the purity screen
    turns away, and a function whose expression body has nowhere
    to put a guard line all leave the assumption broke, reported
    as such. Guard lines use only constructs the purity screen
    allows, so a guarded copy of a testable function stays
    testable. Broke standard probes whose breaking value gives
    no real guard condition — an object value, or no known value
    — are reported with no suggestion rather than offered a
    condition that cannot fire for the input that broke.
  - `runWithGuards(source, options)` is the whole flow in one
    call: battery, result, suggestions, guarded re-run and the
    per-assumption verdicts. `suggestGuards(source, options)` is
    the battery-plus-suggestions half, without verification.

## Repo connect — `src/connect/`

- `connect.js` — what "connected" means for v1 (acceptance criteria
  §2): one repo at a time, identified by `owner/name` with the
  default-branch HEAD SHA recorded at connect time; every read
  (metadata, tree, file contents at that SHA) must work or connect
  fails visibly, names the failing step, and leaves no half-connected
  state. All requests are GETs under the app-token identity — read
  access only, no writes of any kind. For this sprint the only repo
  that may be connected is `lj8-labs/BlindMerge`; any other repo is
  refused in plain language before any request. `disconnect()` stops
  all further reads; `readConnectedTree()` returns the connected
  repo's files at the recorded SHA in the `{ path, source }` shape
  discovery consumes.

## Function discovery — `src/discovery/`

- `discover.js` — the codebase walk (acceptance criteria §3). Files
  are visited in lexicographic path order, functions in source
  order, so the same tree always yields the same list. In-scope
  files are `.js` / `.mjs` / `.cjs`; dependency directories,
  version-control internals, build output, minified files, test
  files and non-JavaScript files are skipped and counted under a
  named category. A discovered function is a named one — a
  declaration, a function/arrow bound to a variable, an object
  property, a class method, or an export — and anonymous inline
  callbacks are counted per file, never listed as functions.
  Eligibility is the extractor's classification (card 34), plus two
  documented extensions the extractor cannot see from one function
  alone: reading or mutating module-level mutable state, and
  mutating an input argument. Every ineligible function carries a
  plain-language reason; nothing ineligible is ever run. Internal
  (non-exported) helpers are discovered and classified like any
  other function, marked `exported: false` — included by stated
  policy, never silently missed. The result reconciles exactly:
  files walked = files scanned + files skipped; functions
  discovered = eligible + ineligible. The walk is bounded at 1,000
  files, with the rest counted as not walked.
- `codeview.js` — the comment/string/regex-blanking view every
  construct search runs against, so literal text is never read as
  code.
- `walk-local.js` — reads a local directory into the same
  `{ path, source }` shape, for fixtures and the scan corpus.
- `tools/verify-discovery.js <corpus-dir>` checks discovery against
  a scan corpus ground truth (`expected-discovery.json`). Against
  the workspace scan corpus it matches exactly: v1 — 60 functions,
  49 eligible (48 exported + 1 internal), 11 ineligible with
  reasons; v2 — 39 functions, 31 eligible, 8 ineligible.

## Scan orchestration — `src/scan/`

- `scan.js` — runs the full engine across a codebase (card 50,
  acceptance criteria §4). `scanTree(files, options)` takes the
  `{ path, source }` shape discovery consumes, runs discovery with
  each function's own source attached, and for every eligible
  function — in deterministic discovery order — extracts its
  assumptions, generates its battery and executes every battery
  input in the sandbox, collecting per-function held/broke results
  for the wall. The per-function run itself is `scanFunction(fn,
  context, options)` — the one implementation of the S1 standard,
  which `scanTree` applies to every function and the wall's
  per-function actions (card 56) apply to a single one.
  `scanConnectedRepo()` scans the connected repo at
  its recorded SHA; `scanLocalTree(dir)` scans a local fixture.
  Bounds: at most 1,000 files walked, 200 eligible functions
  scanned, the battery cap per function, and a 10-minute
  whole-scan limit; a scan that stops early is labelled partial
  and lists every function it did not scan, with its reason. The
  accounting reconciles exactly (discovered = eligible +
  ineligible; eligible = scanned + not scanned) or the scan is
  reported as failed with the discrepancy stated. A repo with no
  eligible functions gets the explicit "no testable functions
  found" state. Every result is labelled with the repo name and
  the exact SHA scanned. Execution adds a supporting preamble
  after the function's own source — eligible sibling helpers,
  literal module-level bindings (including frozen tables) and
  definitions reached through local requires — recorded per
  function as `support`; extraction and battery generation always
  use the function's own source alone, and nothing ineligible is
  ever run or included.
- `tools/run-scan.js <dir>` runs a scan over a local tree (the
  scan corpus included) and prints its accounting.

## Wall — `src/wall/`

- `render.js` — turns runner results into wall HTML. No Node and no
  DOM dependency, so tests and the browser share the same rendering.
  The summary line is built in exactly one place and uses the one
  permitted form of words: the count of inputs run and assumptions
  held.
- `sample-results.json` — real runner output for a sample checkout
  function plus one turned-away function, generated by running the
  runner itself.
- `wall.html` (repo root) — the skeleton page: it streams the sample
  rows in one at a time and flips each tile to held or broke as its
  row lands, then shows the combined summary.
- `copy.js` — every user-facing string the repo-scan wall renders,
  in one module: the summary sentence and count line, the outcome
  state lines, the six plain-language skip reasons, the filter and
  search strings, and the per-function action labels (§6.7). The
  wording follows Design & Growth's repo-scan draft (card 47); a
  wording change touches this file only.
- `scan-wall.js` — turns one scan result (the object `src/scan/`
  produces) into the results wall: the repo summary block with its
  outcome states (failures found, everything held, partial, no
  testable functions, failed), the per-function wall grouped by
  file with the demo tile unchanged, and the skipped and
  not-yet-tested lists with their reasons mapped onto the six
  strings in `copy.js`. No Node and no DOM dependency, like
  `render.js`, so tests and the browser share it; it also renders
  tiles as neutral shells so a page can flip them in live. Each
  scanned function also renders its per-function actions
  (design §6.7) — buttons and an own-input field keyed by the
  function's identity, for a host page to wire.
- `actions.js` — the engine wiring behind those per-function
  actions (card 56): a session built from the scanned tree plus
  the scan result. Re-test re-runs one function through
  `scanFunction` with the identical battery plus any user-added
  inputs; Add your own input records an argument list and re-runs
  so it lands as a tile; Copy result returns the function's
  summary sentence plus its red tiles as plain text. A re-run
  replaces the function's entry in a new scan object with the
  totals recomputed as plain sums — the handed-in scan is never
  mutated — and a re-run that cannot complete reports why and
  keeps the previous result. Node-side, like `src/scan/`.
- `sample-scan.json` — real scan output for a small sample repo,
  generated by running the scan engine itself: five functions
  scanned, two skipped with their reasons.
- `scan-wall.html` (repo root) — the repo-scan wall page: it loads
  the sample scan, renders the summary block and wall, and flips
  tiles in live, function by function, with filter chips, search
  and the failures-first / file-order sort from the design draft.

## PR integration — `src/pr/`

- `changed.js` — what counts as a changed function (acceptance
  criteria §5.1 P3): a named function whose definition — signature
  or body — was added or modified in the PR diff, compared on the
  function's own source text as discovery slices it. A function in
  a changed file whose definition did not change is not changed
  and is not re-checked; a deleted function is listed as removed,
  never counted as tested; a function that moved files with an
  identical definition is listed as moved and not checked.
  `changedFilesBetween` derives the same changed-file list from
  two local trees, for fixtures.
- `check.js` — the proof check itself (§5.2/§5.3). Each changed
  eligible function is run through the full engine — extractor,
  battery, sandbox, in the scan's own execution context — and the
  outcome is judged by deterministic rule only: PASS (GitHub
  conclusion `success`) when at least one changed function was
  fully checked and every assumption held; FAIL (`failure`) when
  any checked function has a broke assumption, a sandbox timeout
  on a battery input included; NO VERDICT (`neutral`) when nothing
  testable changed, when the tooling could not complete the
  check, or when the bound of 50 checked changed functions left
  functions unexamined and nothing already failed — a partial
  check never passes, an error is never a pass, and an error in
  the tooling is never reported as a failure of the code. Guard
  suggestions (card 36) are attached to broke assumptions as text
  only. The result reconciles exactly: changed functions =
  checked + not checked, each not-checked entry with its reason.
- `comment.js` — the summary comment (§6, M1–M8) and the check
  run's output (P8), in that order: header with the head SHA and
  the outcome, the aggregate line in the permitted phrasing, the
  per-function table and every broke assumption's breaking input
  and outcome (red blocks capped at 10), guard suggestions, the
  not-checked list, the bounds notice when a bound was hit, and a
  reference to the full per-input results in the check run's
  detail text. Every payload is held to a 60,000-character budget
  (GitHub refuses, rather than trims, anything over its caps) and
  trimmed by a fixed ladder that never drops the header, the
  aggregate, the totals or the not-checked list. One stated
  difference from Design & Growth's card 47 draft: the criteria's
  §6.1 requires a comment for all three demonstration outcomes,
  so a nothing-testable PR still gets the comment, stating why,
  where the draft's default there was no comment.
- `github.js` — the only GitHub writes in the PR path, and the
  only writes v1 permits (§5.4 P11): one check run per head SHA
  (created in progress, then completed with the judged
  conclusion — never left incomplete) and one summary comment per
  PR, found again by its marker and updated in place on re-runs,
  never reposted. Everything else is a GET under the app-token
  identity the caller supplies. The only repo it will act on is
  `lj8-labs/BlindMerge`; any other repo is refused before any
  request. Creating a check run needs the app's checks
  permission; a refusal is reported in plain language and never
  routed around through another identity.
- `run.js` — the end-to-end run: read the PR, its changed files
  and the JavaScript trees at its base and head SHAs, check the
  changed functions, post the check and the comment. A failure in
  the reads or the engine still completes the check as NO VERDICT
  with the reason stated; a refused check creation is reported to
  the caller while the comment is still attempted.
- `tools/run-pr-check.js <pr-number> [--dry-run]` runs that flow
  against a real PR of this repo under the lj8-builder app token
  (`BLINDMERGE_GITHUB_TOKEN`); the dry run prints the outcome and
  the comment it would post, without any write. The demonstration
  set (§6.1) — a broke-assumption PR failing, an all-held PR
  passing, a nothing-testable PR returning no verdict, and a
  re-push updating the single comment — is exercised end-to-end
  in `test/pr.test.js` over an injected GitHub API, and the same
  flow is what posts to real PRs of this repo.

## Tests

`npm test` covers: extractor output shape, determinism, guard
awareness, dead-code and literal handling, and the out-of-scope
result; battery coverage of every extractor input class, standard
probe applicability per parameter role, battery determinism, the
cap, user-supplied inputs, and execution of the full battery
through the runner onto the wall; guard coverage of every extractor input class, at most one
one-line guard per broke assumption, suggestion determinism, the
no-writes rule, identical-battery re-runs, and flips to held only
where the re-run shows the guard working; discovery file classification, eligibility screening, determinism and exact reconciliation against the scan corpus, and repo connect's read-only behaviour; scan orchestration across a codebase — the full accounting and its reconciliation, the file / function / time bounds with partial labelling, the zero-eligible state, re-scan determinism, execution-context inclusion, and an end-to-end scan of the scan corpus; plus sandbox execution, realm
isolation (no host reach, no argument mutation, no state between
runs), the time limit, the memory limit, a never-settling promise,
every purity rejection, wall rendering and escaping, the summary
phrasing, and a scan of every file in this change against the
language rule; plus the PR integration — changed-function
detection, the three check outcomes and the bound that caps a
partial check, the summary comment's required contents, the two
permitted writes with the comment updated in place, and an
end-to-end run of all three outcomes plus a re-push over an
injected GitHub API.
