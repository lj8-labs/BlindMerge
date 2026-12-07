// Scan orchestration across a codebase for BlindMerge.
//
// Implements §4 of the v1 acceptance criteria:
//
//   - A function counts as scanned (S1) only when the full engine
//     has run on it at the scan's recorded SHA: assumptions extracted,
//     battery generated, every battery input
//     executed in the sandbox, and a per-assumption
//     held/broke result recorded. Anything less is recorded as not
//     scanned, with one of the S4 reasons.
//   - A repo scan is complete (S2) only when every eligible function
//     is accounted for and the reconciliation in S5 holds. A scan
//     that stopped early — a bound or the time limit — is labelled
//     partial everywhere it appears, never presented as complete.
//   - Bounds (S3): at most 1,000 files walked, at most 200 eligible
//     functions scanned, per-function sandbox and battery caps, and
//     a 10-minute whole-scan limit. Walk and discovery order are
//     the deterministic D1 order, so re-running a scan at the same
//     SHA selects the same functions, runs the same inputs and
//     produces the same results (S3e).
//   - Every scan reports the full accounting (S4): files walked and
//     skipped by category, functions discovered / eligible /
//     scanned / ineligible / not scanned (each with its reason),
//     and the summed totals. No function appears in two categories
//     and none in none of them.
//   - Reconciliation (S5): discovered = eligible + ineligible and
//     eligible = scanned + not-scanned. If the counts do not
//     reconcile, the scan is reported as failed with the discrepancy
//     stated — never silently adjusted and never shown as complete.
//   - Zero eligible functions (S6) is its own state: "no testable
//     functions found", with the discovery accounting shown. It is
//     never phrased with the summary line at N = 0.
//   - Every result is labelled with the repo name and the exact
//     commit SHA scanned (S8).
//
// Eligibility is the extractor's classification, applied by
// discovery (§3 D5). This module adds no
// second definition of purity: it runs exactly the functions
// discovery marked eligible, and never runs an ineligible one.
//
// Execution context: a function's own source rarely stands alone —
// it may call a sibling helper in the same file, read a frozen
// module-level table, or use a helper pulled in by a local require
// between modules in the same tree. Extraction and battery
// generation always run on the function's own source alone. Only
// execution adds a supporting preamble after the function's source:
// the own sources of eligible sibling functions it names, literal
// module-level bindings it names (including frozen tables), and
// eligible functions or literal bindings reached through a local
// require — each included once, in a fixed order, with the names
// included and the names that could not be included recorded on
// the function's result. Nothing ineligible is ever included, and
// nothing outside the scanned tree is read.
//
// Everything in the decision path is a deterministic rule. The one
// clock read is the whole-scan time bound itself (S3d); no time
// value is recorded in the result, so a re-scan at the same SHA
// reproduces the same result object.

import { discoverInTree } from "../discovery/discover.js";
import { buildCodeView, braceDepths } from "../discovery/codeview.js";
import { extractAssumptions } from "../extractor/extract.js";
import { generateBattery, BATTERY_CAP } from "../battery/generate.js";
import { runCases } from "../runner/sandbox.js";
import { suggestForResult } from "../guard/suggest.js";
import { readLocalTree } from "../discovery/walk-local.js";
import { getConnection, readConnectedTree } from "../connect/connect.js";

export const SCAN_LIMITS = Object.freeze({
  maxFiles: 1000,
  maxFunctions: 200,
  timeLimitMs: 10 * 60 * 1000,
});

// The S4 not-scanned reasons, verbatim. A not-scanned entry's
// `reason` is always one of these; a plainer explanation, where one
// helps, travels separately as `detail`.
export const NOT_SCANNED = Object.freeze({
  bound: "scan bound reached",
  timeLimit: "scan time limit reached",
  timedOut: "timed out in sandbox",
  error: "extraction/execution error",
});

const MAX_SUPPORT = 32;
const IDENT = "[A-Za-z_$][\\w$]*";

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The §1.4 summary phrasing for a set of totals, extended — never
// replaced — when some assumptions broke.
export function scanSummaryLine(totals) {
  const broke = totals.assumptionsTested - totals.assumptionsHeld;
  if (broke > 0) {
    return `tested against ${totals.inputs} inputs, ${totals.assumptionsHeld} of ` +
      `${totals.assumptionsTested} assumptions held, ${broke} broke.`;
  }
  return `tested against ${totals.inputs} inputs, ${totals.assumptionsHeld} assumptions held.`;
}

// The S5 reconciliation identities, checked from the counts — a
// pure function of its input so the failure branch is testable.
export function checkScanReconciliation(counts) {
  const discoveredOk = counts.discovered === counts.eligible + counts.ineligible;
  const eligibleOk = counts.eligible === counts.scanned + counts.notScanned;
  return { discoveredOk, eligibleOk, ok: discoveredOk && eligibleOk };
}

// ---------------------------------------------------------------------------
// Execution context: supporting definitions for one function
// ---------------------------------------------------------------------------

// Identifiers named in a piece of source, read from the code view so
// text inside literals and comments never counts as a reference.
function referencedNames(text) {
  const view = buildCodeView(text);
  const names = new Set();
  for (const match of view.matchAll(new RegExp(IDENT, "g"))) names.add(match[0]);
  return names;
}

// Names a piece of source declares for itself (bindings, function
// names, catch names, and the names its parameter list binds).
// A support candidate with one of these names is shadowed inside
// the function and is never included for it.
function declaredNames(text) {
  const view = buildCodeView(text);
  const names = new Set();
  for (const match of view.matchAll(new RegExp(`(?:const|let|var|function)\\s+(${IDENT})`, "g"))) {
    names.add(match[1]);
  }
  for (const match of view.matchAll(new RegExp(`catch\\s*\\(\\s*(${IDENT})`, "g"))) {
    names.add(match[1]);
  }
  // Parameter names: the binding side of each top-level parameter
  // (the part before any default value) of a leading declaration
  // or binding shape.
  const head = view.match(new RegExp(
    `^\\s*(?:async\\s+)?(?:function\\s*(?:${IDENT})?|(?:const|let|var)\\s+${IDENT}\\s*=\\s*(?:async\\s+)?(?:function\\s*(?:${IDENT})?)?)\\s*\\(`));
  if (head) {
    const open = head[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let k = open; k < view.length; k += 1) {
      if (view[k] === "(") depth += 1;
      else if (view[k] === ")") { depth -= 1; if (depth === 0) { close = k; break; } }
    }
    if (close !== -1) {
      const parts = [];
      let inner = 0;
      let current = "";
      for (const ch of view.slice(open + 1, close)) {
        if ("([{".includes(ch)) inner += 1;
        if (")]}".includes(ch)) inner -= 1;
        if (ch === "," && inner === 0) { parts.push(current); current = ""; }
        else current += ch;
      }
      if (current.trim() !== "") parts.push(current);
      for (const part of parts) {
        let side = part;
        let level = 0;
        for (let k = 0; k < part.length; k += 1) {
          if ("([{".includes(part[k])) level += 1;
          else if (")]}".includes(part[k])) level -= 1;
          else if (part[k] === "=" && level === 0) { side = part.slice(0, k); break; }
        }
        for (const name of side.matchAll(new RegExp(IDENT, "g"))) names.add(name[0]);
      }
    }
  }
  return names;
}

// Top-level simple bindings of a file: name -> raw value text. The
// value is captured from the original source (the code view blanks
// the string contents a value may need) up to the end of its
// statement in the view. Bindings inside a function body belong to
// that function, not to the module namespace, and are not captured.
function bindingValues(source) {
  const view = buildCodeView(source);
  const depths = braceDepths(view);
  const values = new Map();
  const pattern = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var)\\s+(${IDENT})\\s*=\\s*`, "g");
  let m;
  while ((m = pattern.exec(view)) !== null) {
    const keywordAt = m.index + m[0].search(/(?:const|let|var)\s/);
    if (depths[keywordAt] !== 0) continue;
    const start = m.index + m[0].length;
    let depth = 0;
    let end = view.length;
    for (let k = start; k < view.length; k += 1) {
      const ch = view[k];
      if ("([{".includes(ch)) depth += 1;
      else if (")]}".includes(ch)) depth -= 1;
      else if (depth === 0 && (ch === ";" || ch === "\n")) { end = k; break; }
    }
    const valueText = source.slice(start, end).trim();
    if (valueText !== "" && !values.has(m[1])) values.set(m[1], valueText);
  }
  return values;
}

// A binding value counts as a literal for support purposes when it
// is built only from literal pieces: numbers, strings, booleans,
// null, undefined, NaN, infinities, arrays and objects of those,
// unary signs, and Object.freeze wrapped around any of those. Any
// other identifier, call, template interpolation or operator makes
// it not a literal, and it is left out.
function isLiteralValue(valueText) {
  if (valueText.includes("`")) return false;
  const withoutStrings = valueText
    .replace(/'(?:\\.|[^'\\])*'/g, " ")
    .replace(/"(?:\\.|[^"\\])*"/g, " ");
  if (/=>|\brequire\b|\bfunction\b|\bnew\b/.test(withoutStrings)) return false;
  // Object keys are names, not references: drop them before the
  // identifier check, so { max: 10 } reads as the literal it is.
  const withoutKeys = withoutStrings.replace(new RegExp(`${IDENT}\\s*:`, "g"), " ");
  const allowed = new Set(["Object", "freeze", "true", "false", "null", "undefined", "NaN", "Infinity"]);
  for (const match of withoutKeys.matchAll(new RegExp(IDENT, "g"))) {
    if (!allowed.has(match[0])) return false;
  }
  return true;
}

// Local require bindings of a file, read from the raw source (the
// module path lives inside a string literal). Only relative paths
// are recorded; anything else cannot resolve inside the tree.
// Each entry: { local, member, exported, rel } — exactly one of
// member / exported / neither describes how the binding reaches
// into the required module.
function requireBindings(source) {
  const depths = braceDepths(buildCodeView(source));
  const bindings = [];
  const whole = new RegExp(
    `(?:const|let|var)\\s+(${IDENT})\\s*=\\s*require\\(\\s*["'](\\.[^"']*)["']\\s*\\)` +
    `(?:\\s*\\.\\s*(${IDENT}))?`, "g");
  let m;
  while ((m = whole.exec(source)) !== null) {
    if (depths[m.index] !== 0) continue;
    bindings.push({ local: m[1], rel: m[2], member: m[3] ?? null, exported: null });
  }
  const destructured = new RegExp(
    `(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*require\\(\\s*["'](\\.[^"']*)["']\\s*\\)`, "g");
  while ((m = destructured.exec(source)) !== null) {
    if (depths[m.index] !== 0) continue;
    for (const part of m[1].split(",")) {
      const entry = part.trim().match(new RegExp(`^(${IDENT})(?:\\s*:\\s*(${IDENT}))?$`));
      if (entry) {
        bindings.push({ local: entry[2] ?? entry[1], rel: m[2], member: null, exported: entry[1] });
      }
    }
  }
  return bindings;
}

// Resolve a relative require path against the requiring file's
// directory, inside the scanned tree only.
function resolveLocalPath(fromFile, rel, fileMap) {
  const dir = fromFile.split("/").slice(0, -1);
  for (const part of rel.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") dir.pop();
    else dir.push(part);
  }
  const base = dir.join("/");
  for (const candidate of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`,
    `${base}/index.js`, `${base}/index.mjs`, `${base}/index.cjs`]) {
    if (fileMap.has(candidate)) return candidate;
  }
  return null;
}

// Build the execution source for one eligible function: its own
// source first (the shape the runner reads its name from), then the
// supporting definitions it needs, then any shims binding a local
// name to an included definition of a different name. Exported so
// the PR integration executes a changed function in
// exactly the context a repo scan would — one execution rule, not
// two.
export function buildExecutionSource(target, context) {
  const { fileMap, functionsByFile } = context;
  const included = [];
  const includedKeys = new Set();
  const shims = [];
  const unresolved = new Set();
  const boundNames = new Set([target.name, ...declaredNames(target.source)]);
  const queue = [{ file: target.file, text: target.source }];

  const includeFunction = (fn) => {
    const key = `fn:${fn.file}:${fn.name}:${fn.line}`;
    if (includedKeys.has(key)) return true;
    if (included.length >= MAX_SUPPORT) return false;
    includedKeys.add(key);
    included.push({ label: `${fn.name} (${fn.file})`, text: fn.source });
    boundNames.add(fn.name);
    queue.push({ file: fn.file, text: fn.source });
    return true;
  };
  const includeLiteral = (file, name, valueText) => {
    const key = `lit:${file}:${name}`;
    if (includedKeys.has(key)) return true;
    if (included.length >= MAX_SUPPORT) return false;
    includedKeys.add(key);
    included.push({ label: `${name} (${file})`, text: `const ${name} = ${valueText};` });
    boundNames.add(name);
    queue.push({ file, text: valueText });
    return true;
  };
  // Find a named definition (eligible function or literal binding)
  // in one file of the tree. Returns "included" / "present" (the
  // name exists there but cannot be included) / "absent".
  const includeFromFile = (file, name) => {
    const fn = (functionsByFile.get(file) ?? [])
      .find((f) => f.name === name && f.eligible);
    if (fn) return includeFunction(fn) ? "included" : "present";
    const anyFn = (functionsByFile.get(file) ?? []).some((f) => f.name === name);
    if (anyFn) return "present";
    const values = bindingValues(fileMap.get(file) ?? "");
    if (values.has(name)) {
      if (isLiteralValue(values.get(name))) {
        return includeLiteral(file, name, values.get(name)) ? "included" : "present";
      }
      return "present";
    }
    return "absent";
  };
  const shim = (local, definedName) => {
    if (local === definedName || boundNames.has(local)) return;
    shims.push(`const ${local} = ${definedName};`);
    boundNames.add(local);
  };

  while (queue.length > 0) {
    const item = queue.shift();
    const fileSource = fileMap.get(item.file) ?? "";
    const values = bindingValues(fileSource);
    const requires = requireBindings(fileSource);
    // Names this piece of source declares for itself shadow the
    // module namespace inside it, for the target and for every
    // supporting definition alike.
    const ownNames = declaredNames(item.text);
    const refs = [...referencedNames(item.text)]
      .filter((name) => !boundNames.has(name) && !ownNames.has(name))
      .sort();
    for (const ref of refs) {
      if (boundNames.has(ref)) continue;
      // 1. A definition in the same file.
      if (includeFromFile(item.file, ref) === "included") continue;
      // 2. A binding whose value reaches through a require:
      //    const LIMITS = constants.LIMITS, or a direct
      //    require("...").MEMBER value.
      const valueText = values.get(ref);
      const memberValue = valueText
        ? valueText.match(new RegExp(`^(${IDENT})\\s*\\.\\s*(${IDENT})$`))
        : null;
      const directRequire = valueText
        ? valueText.match(/^require\(\s*["'](\.[^"']*)["']\s*\)\s*\.\s*([A-Za-z_$][\w$]*)$/)
        : null;
      let resolved = false;
      if (memberValue) {
        const req = requires.find((r) => r.local === memberValue[1] && !r.member && !r.exported);
        if (req) {
          const targetFile = resolveLocalPath(item.file, req.rel, fileMap);
          if (targetFile && includeFromFile(targetFile, memberValue[2]) === "included") {
            shim(ref, memberValue[2]);
            resolved = true;
          }
        }
      } else if (directRequire) {
        const targetFile = resolveLocalPath(item.file, directRequire[1], fileMap);
        if (targetFile && includeFromFile(targetFile, directRequire[2]) === "included") {
          shim(ref, directRequire[2]);
          resolved = true;
        }
      }
      if (resolved) continue;
      // 3. A require binding under this very name.
      const req = requires.find((r) => r.local === ref);
      if (req) {
        const targetFile = resolveLocalPath(item.file, req.rel, fileMap);
        if (targetFile) {
          if (req.member || req.exported) {
            const wanted = req.member ?? req.exported;
            if (includeFromFile(targetFile, wanted) === "included") {
              shim(ref, wanted);
              continue;
            }
          } else {
            // Whole-module binding: include each member the text
            // names as ref.MEMBER, then bind the local name to an
            // object holding exactly those members.
            const view = buildCodeView(item.text);
            const members = new Set();
            for (const use of view.matchAll(new RegExp(`\\b${escapeRegExp(ref)}\\s*\\.\\s*(${IDENT})`, "g"))) {
              members.add(use[1]);
            }
            const held = [];
            for (const member of [...members].sort()) {
              if (includeFromFile(targetFile, member) === "included") held.push(member);
              else unresolved.add(`${ref}.${member}`);
            }
            if (held.length > 0) {
              shims.push(`const ${ref} = { ${held.join(", ")} };`);
              boundNames.add(ref);
              continue;
            }
          }
        }
        unresolved.add(ref);
        continue;
      }
      // 4. Nothing in the tree defines this name for the function.
      //    It is recorded only when the function's own file does
      //    define the name in a form that cannot be included (an
      //    ineligible function, a non-literal binding) — built-in
      //    names and names from outside the tree are not scan
      //    findings and are not listed.
      const presentInFile =
        (functionsByFile.get(item.file) ?? []).some((f) => f.name === ref) ||
        values.has(ref);
      if (presentInFile) unresolved.add(ref);
    }
  }

  const parts = [target.source, ...included.map((entry) => entry.text), ...shims];
  return {
    source: parts.join("\n"),
    support: {
      included: included.map((entry) => entry.label),
      unresolved: [...unresolved].sort(),
    },
  };
}

// ---------------------------------------------------------------------------
// One function, run in full
// ---------------------------------------------------------------------------

// Run the full engine on ONE eligible function: build its
// execution source, extract its assumptions, generate the battery
// (with any user-supplied inputs ordered into it by the battery
// itself, after the targeted cases), execute every case in the
// sandbox, and record the per-assumption held/broke result — the
// S1 standard for a single function. This is the one place that
// standard is implemented: scanTree runs it for every function in
// a repo scan, and the wall's per-function actions
// (design §6.7) run it to re-test a single function, so a re-test
// is the same run a scan performs, not a second engine.
//
// fn is a discovery record carrying its source; context is the
// tree context buildExecutionSource needs ({ fileMap,
// functionsByFile }). Options: batteryCap (S3c), runner (the
// sandbox limits), customInputs (argument lists a user supplied
// for this function — design §6.7's added inputs).
//
// Returns { scanned: entry } in the shape scanTree's scanned list
// carries, or { notScanned: entry } with one of the S4 reasons —
// the same accounting a whole scan records for the function.
export async function scanFunction(fn, context, options = {}) {
  const batteryCap = options.batteryCap ?? BATTERY_CAP;
  const customInputs = options.customInputs ?? [];
  const notScannedEntry = (reason, detail) => ({
    name: fn.name, file: fn.file, line: fn.line, reason, detail,
  });

  const { source: executionSource, support } = buildExecutionSource(fn, context);

  const extraction = extractAssumptions(fn.source);
  if (!extraction.testable) {
    return {
      notScanned: notScannedEntry(NOT_SCANNED.error,
        extraction.rejectionReason ?? "the extractor could not list assumptions for this function"),
    };
  }
  const battery = generateBattery(fn.source, { extraction, cap: batteryCap, customInputs });
  if (!battery.testable || battery.total === 0) {
    return {
      notScanned: notScannedEntry(NOT_SCANNED.error,
        battery.testable
          ? "the battery generated no inputs for this function"
          : (battery.rejectionReason ?? "the battery could not be built for this function")),
    };
  }

  let result;
  try {
    result = await runCases(executionSource, battery.cases, options.runner ?? {});
  } catch (err) {
    return {
      notScanned: notScannedEntry(NOT_SCANNED.error,
        `execution stopped: ${err && err.message ? err.message : String(err)}`),
    };
  }
  if (result.rejected) {
    return {
      notScanned: notScannedEntry(NOT_SCANNED.error,
        result.rejectionReason ?? "the runner turned this function away"),
    };
  }
  if (result.rows.length > 0 &&
    result.rows.every((row) => row.outcome === "timed-out" || row.outcome === "limit-exceeded")) {
    return {
      notScanned: notScannedEntry(NOT_SCANNED.timedOut,
        "no input finished executing inside the sandbox limits"),
    };
  }

  // Per-assumption results, in battery order: an assumption held
  // only when every row that tested it held.
  const assumptions = [];
  const byId = new Map();
  for (const testCase of battery.cases) {
    if (!byId.has(testCase.id)) {
      const entry = { id: testCase.id, assumption: testCase.assumption, held: true };
      byId.set(testCase.id, entry);
      assumptions.push(entry);
    }
  }
  for (const row of result.rows) {
    const entry = byId.get(row.caseId);
    if (entry && row.status !== "held") entry.held = false;
  }

  const summary = {
    inputs: result.summary.inputs,
    assumptionsTested: result.summary.assumptionsTested,
    assumptionsHeld: result.summary.assumptionsHeld,
    assumptionsBroke: result.summary.assumptionsTested - result.summary.assumptionsHeld,
  };

  // Guard suggestions for the assumptions that did not hold:
  // text only, attached after the outcome is already decided,
  // exactly as the PR check attaches them (src/pr/check.js), so
  // a scan wall's red tiles carry the same suggested guard a PR
  // check's do. The suggester offers no guard for a small set of
  // assumptions whose fix is a change to the computation itself
  // rather than an early exit; those rows keep no guard field
  // and the wall omits the block rather than inventing one.
  const guardByCase = new Map();
  try {
    const suggestions = suggestForResult(fn.source, result, { battery, extraction });
    for (const suggestion of suggestions.suggestions) {
      guardByCase.set(suggestion.assumptionId, suggestion.guard);
    }
  } catch {
    // A suggestion that cannot be built is simply absent; it
    // never changes the result above.
  }

  return {
    scanned: {
      name: fn.name,
      file: fn.file,
      line: fn.line,
      exported: fn.exported,
      battery: {
        cap: battery.cap, total: battery.total,
        generated: battery.generated, truncated: battery.truncated,
      },
      assumptions,
      rows: result.rows.map((row) => ({
        caseId: row.caseId, assumption: row.assumption, input: row.input,
        status: row.status, outcome: row.outcome, output: row.output,
        ...(row.status !== "held" && guardByCase.has(row.caseId)
          ? { guard: guardByCase.get(row.caseId) }
          : {}),
      })),
      summary,
      summaryLine: scanSummaryLine(summary),
      support,
    },
  };
}

// ---------------------------------------------------------------------------
// The scan itself
// ---------------------------------------------------------------------------

// Scan a tree of files: [{ path, source }] in any order (the walk
// sorts them, D1). Options:
//   repo, sha     — the S8 label for the result
//   maxFiles      — files walked (S3a, at most 1,000)
//   maxFunctions  — eligible functions scanned (S3b)
//   timeLimitMs   — whole-scan limit (S3d)
//   batteryCap    — per-function battery cap (S3c)
//   runner        — { timeoutMs, memoryLimitMb } for the sandbox
//   now           — clock for the time bound only; injectable so
//                   the bound can be exercised deterministically
export async function scanTree(files, options = {}) {
  const maxFiles = Math.min(options.maxFiles ?? SCAN_LIMITS.maxFiles, SCAN_LIMITS.maxFiles);
  const maxFunctions = Math.min(options.maxFunctions ?? SCAN_LIMITS.maxFunctions, SCAN_LIMITS.maxFunctions);
  const timeLimitMs = options.timeLimitMs ?? SCAN_LIMITS.timeLimitMs;
  const batteryCap = options.batteryCap ?? BATTERY_CAP;
  const now = options.now ?? Date.now;
  const repo = options.repo ?? null;
  const sha = options.sha ?? null;

  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const walkedFiles = sorted.slice(0, maxFiles);
  const filesNotWalked = sorted.length - walkedFiles.length;

  const discovery = discoverInTree(walkedFiles, { includeSource: true });
  const fileMap = new Map(walkedFiles.map((f) => [f.path, f.source]));
  const functionsByFile = new Map();
  for (const fn of discovery.functions) {
    if (!functionsByFile.has(fn.file)) functionsByFile.set(fn.file, []);
    functionsByFile.get(fn.file).push(fn);
  }

  const scanned = [];
  const notScanned = [];
  const totals = { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0 };
  let stoppedEarly = filesNotWalked > 0;
  const partialReasons = [];
  if (filesNotWalked > 0) partialReasons.push(NOT_SCANNED.bound);

  const startedAt = now();
  let index = 0;
  for (const fn of discovery.eligible) {
    index += 1;
    if (index > maxFunctions) {
      notScanned.push({ name: fn.name, file: fn.file, line: fn.line, reason: NOT_SCANNED.bound });
      stoppedEarly = true;
      if (!partialReasons.includes(NOT_SCANNED.bound)) partialReasons.push(NOT_SCANNED.bound);
      continue;
    }
    if (now() - startedAt >= timeLimitMs) {
      notScanned.push({ name: fn.name, file: fn.file, line: fn.line, reason: NOT_SCANNED.timeLimit });
      stoppedEarly = true;
      if (!partialReasons.includes(NOT_SCANNED.timeLimit)) partialReasons.push(NOT_SCANNED.timeLimit);
      continue;
    }

    const outcome = await scanFunction(fn, { fileMap, functionsByFile },
      { batteryCap, runner: options.runner });
    if (outcome.notScanned) {
      notScanned.push(outcome.notScanned);
      continue;
    }
    totals.inputs += outcome.scanned.summary.inputs;
    totals.assumptionsTested += outcome.scanned.summary.assumptionsTested;
    totals.assumptionsHeld += outcome.scanned.summary.assumptionsHeld;
    scanned.push(outcome.scanned);
  }

  const counts = {
    discovered: discovery.functions.length,
    eligible: discovery.eligible.length,
    ineligible: discovery.ineligible.length,
    scanned: scanned.length,
    notScanned: notScanned.length,
  };
  const reconciliation = checkScanReconciliation(counts);
  const totalsOut = {
    ...totals,
    assumptionsBroke: totals.assumptionsTested - totals.assumptionsHeld,
  };

  let state;
  let failure = null;
  if (!reconciliation.ok) {
    state = "failed";
    failure = "The scan counts do not reconcile: " +
      `discovered ${counts.discovered} against eligible ${counts.eligible} + ineligible ${counts.ineligible}; ` +
      `eligible ${counts.eligible} against scanned ${counts.scanned} + not scanned ${counts.notScanned}. ` +
      "This scan is not a result and must not be shown as one.";
  } else if (counts.eligible === 0 && filesNotWalked === 0) {
    state = "no testable functions found";
  } else if (stoppedEarly || counts.scanned === 0) {
    state = "partial";
  } else {
    state = "complete";
  }

  return {
    repo,
    sha,
    label: repo
      ? (sha ? `${repo} @ ${sha}` : `${repo} (no recorded SHA, local tree)`)
      : "local tree (no recorded SHA)",
    state,
    complete: state === "complete" || state === "no testable functions found",
    partial: state === "partial",
    partialReasons,
    ...(failure ? { failure } : {}),
    bounds: { maxFiles, maxFunctions, timeLimitMs, batteryCap },
    files: {
      walked: discovery.filesWalked,
      scanned: discovery.filesScanned,
      skipped: discovery.filesSkipped,
      skippedByCategory: discovery.skippedByCategory,
      notWalked: filesNotWalked,
    },
    counts: { ...counts, anonymousCallbacks: discovery.anonymousCallbacks },
    totals: totalsOut,
    summaryLine: state !== "failed" && counts.scanned > 0 && totalsOut.inputs > 0
      ? scanSummaryLine(totalsOut)
      : null,
    scanned,
    ineligible: discovery.ineligible.map((fn) => ({
      name: fn.name, file: fn.file, line: fn.line, reason: fn.reason,
    })),
    notScanned,
    reconciliation,
  };
}

// Scan the connected repo at its recorded SHA. Refuses in
// plain language when nothing is connected, and passes a read
// failure through the same way — a scan that could not read the
// repo is not a scan result.
export async function scanConnectedRepo(options = {}) {
  const connection = getConnection();
  if (!connection) {
    return { ok: false, reason: "Not connected: connect a repo before scanning it." };
  }
  const tree = await readConnectedTree(options.readOptions ?? {});
  if (!tree.ok) return { ok: false, reason: tree.reason };
  const scan = await scanTree(tree.files, { ...options, repo: tree.repo, sha: tree.headSha });
  return { ok: true, scan };
}

// Scan a local directory (a test fixture, or the scan
// corpus used as one under §2 C6). Repo and SHA labelling are the
// caller's to supply in options; a local tree has no recorded SHA
// of its own.
export async function scanLocalTree(rootDir, options = {}) {
  return scanTree(readLocalTree(rootDir), options);
}
