// The C# adapter: the language adapter interface's fourth
// implementation, registered after JavaScript, TypeScript and
// Python.
//
// Every stage that exists for C# is assembled here:
//
//   - classify / discover: src/discovery/csharp.js, finding C#
//     methods in a file or a repo tree and classifying each
//     one's eligibility, on the C# parse tree.
//   - screen: src/runner/purity-csharp.js, the deterministic
//     purity screen over a single C# method's source.
//   - extract: src/extractor/extract-csharp.js, the
//     deterministic assumption extractor over a single C#
//     method's source, on the same parse tree.
//   - values: src/battery/csharp.js, the standard battery in
//     C#'s values, generated from each parameter's declared
//     type (the C# battery's own header records the table).
//   - execute: src/runner/csharp.js, the C# harness runner: the
//     source is built once with the .NET SDK and run as a
//     separate process, cases crossing as JSON lines in the
//     shared tagged encoding.
//   - guard: src/guard/csharp.js, the C# guard templates.
//
// Three stages need a thin wrapper to meet the adapter
// contract, and all three wrappers are recorded here so they
// are not mistaken for stage behaviour:
//
//   - classifyPath: classifyCSharpPath returns the category
//     string, or null for an in-scope file. The adapter contract
//     wants { inScope, category }, so the wrapper converts the
//     one shape to the other and changes nothing else.
//   - discoverInTree: discoverCSharpInTree returns its own
//     accounting shape ({ functions, ineligible, skippedFiles,
//     summary }), where functions holds only the eligible
//     methods. The adapter contract, and the scan and PR check
//     layers that consume it, want the shape the other adapters
//     return: every function in functions, the eligible /
//     ineligible split beside it, and filesSkipped as
//     { path, category }. The wrapper therefore walks the tree
//     itself, in the same way the Python adapter's walk does,
//     delegating per-file discovery to discoverCSharpInSource
//     and path classification to classifyCSharpPath. The direct
//     discoverCSharpInTree export below is unchanged for its
//     own callers and tests.
//   - execute: runCSharpCases names the method it runs
//     explicitly, where the adapter contract's execute receives
//     only the execution source. The wrapper reads the name
//     from the purity screen's analysis of that source (the
//     execution source's first method is the one under test:
//     buildExecutionSource puts the target first), the same
//     derivation runPythonCases performs for Python, and hands
//     source, name and cases to the harness runner unchanged.
//     A source the screen turns away lands as the rejected
//     result the Python runner returns for the same refusal.
//
// Registration (card 205) is the integration step this file's
// header previously recorded as remaining: every stage now
// exists, so the adapter is assembled here and added to
// ADAPTERS in src/language/adapter.js, the way the Python pack
// registered its adapter once every stage it delegates to
// existed. Registering it makes adapterForFile route .cs files
// to it, which unblocks the C# benchmark gate (card 183): the
// gate's own measurements (extractor-direct 30/30, the harness
// reproducing the locked corpus outcomes) were already on
// record, and registration is the step that lets the full
// pipeline run them through the adapter.

import {
  CSHARP_EXTENSIONS,
  classifyCSharpPath,
  discoverCSharpInSource,
} from "../discovery/csharp.js";
import { MAX_FILES_WALKED } from "../discovery/discover.js";
import { checkCSharpPurity } from "../runner/purity-csharp.js";
import { extractCSharpAssumptions } from "../extractor/extract-csharp.js";
import { runCSharpCases } from "../runner/csharp.js";
import type { CSharpRunOptions } from "../runner/csharp.js";
import { generateCSharpBattery } from "../battery/csharp.js";
import { BATTERY_CAP } from "../battery/generate.js";
import { suggestCSharpForResult } from "../guard/csharp.js";
import type { FunctionResult, RunnerCase } from "../runner/sandbox.js";
import type { LanguageAdapter } from "./adapter.js";

export {
  CSHARP_EXTENSIONS,
  classifyCSharpPath,
  discoverCSharpInSource,
  discoverCSharpInTree,
} from "../discovery/csharp.js";
export { checkCSharpPurity as screenCSharp } from "../runner/purity-csharp.js";
export {
  extractCSharpAssumptions as extractCSharp,
  extractAllCSharp,
} from "../extractor/extract-csharp.js";
export {
  runCSharpCases as executeCSharp,
  runCSharpSingle,
} from "../runner/csharp.js";
export {
  generateCSharpBattery as valuesCSharp,
  runCSharpBattery,
} from "../battery/csharp.js";
export {
  suggestCSharpForResult as guardCSharp,
  coveredCSharpGuardClasses,
} from "../guard/csharp.js";

// Whether a path is in C#'s scan scope, in the adapter
// contract's shape: classifyCSharpPath's category, or null and
// in scope when it returns null.
function classifyCSharpAdapterPath(path: string): { inScope: boolean; category: string | null } {
  const category = classifyCSharpPath(path);
  return { inScope: category === null, category };
}

// Discovery over a whole tree, in the adapter contract's shape
// (the same accounting shape the JavaScript, TypeScript and
// Python adapters return), built from the C# per-file discovery
// and path classification.
function discoverCSharpAdapterInTree(files: any, options: any = {}): any {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const walked = sorted.slice(0, MAX_FILES_WALKED);
  const filesNotWalked = sorted.length - walked.length;

  const functions: any[] = [];
  const filesSkipped: any[] = [];
  const anonymousByFile: Record<string, number> = {};
  let filesScanned = 0;

  for (const file of walked) {
    const classification = classifyCSharpAdapterPath(file.path);
    if (!classification.inScope) {
      filesSkipped.push({ path: file.path, category: classification.category });
      continue;
    }
    filesScanned += 1;
    const found = discoverCSharpInSource(file.path, file.source, options);
    functions.push(...found.functions);
    if (found.anonymousCallbacks > 0) anonymousByFile[file.path] = found.anonymousCallbacks;
  }

  const eligible = functions.filter((f) => f.eligible);
  const ineligible = functions.filter((f) => !f.eligible);
  const anonymousCallbacks = Object.values(anonymousByFile).reduce((a, b) => a + b, 0);

  const skippedByCategory: any = {};
  for (const skipped of filesSkipped) {
    skippedByCategory[skipped.category] = (skippedByCategory[skipped.category] ?? 0) + 1;
  }

  const reconciliation: any = {
    filesReconcile: walked.length === filesScanned + filesSkipped.length,
    functionsReconcile: functions.length === eligible.length + ineligible.length,
    everyIneligibleHasReason: ineligible.every((f) => typeof f.reason === "string" && f.reason.length > 0),
  };
  reconciliation.ok = reconciliation.filesReconcile &&
    reconciliation.functionsReconcile && reconciliation.everyIneligibleHasReason;

  return {
    filesWalked: walked.length,
    filesScanned,
    filesSkipped,
    skippedByCategory,
    filesNotWalked,
    functions,
    eligible,
    ineligible,
    anonymousByFile,
    anonymousCallbacks,
    reconciliation,
  };
}

// Execute cases against one C# method's execution source,
// through the harness runner: the method's name is read from
// the purity screen's analysis of the source, as the header
// records, and a source the screen turns away is rejected with
// the screen's own code and reason.
async function executeCSharpAdapter(
  source: string,
  cases: RunnerCase[],
  options: CSharpRunOptions = {},
): Promise<FunctionResult> {
  if (!Array.isArray(cases)) throw new TypeError("cases must be a list");
  const screen = checkCSharpPurity(source);
  if (!screen.ok) {
    return {
      functionName: null,
      rejected: true,
      rejectionCode: screen.code,
      rejectionReason: screen.reason,
      rows: [],
      summary: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0 },
    };
  }
  return runCSharpCases(source, screen.name, cases, options);
}

export const csharpAdapter: LanguageAdapter = {
  id: "csharp",
  extensions: CSHARP_EXTENSIONS,
  classifyPath: (path) => classifyCSharpAdapterPath(path),
  discoverInSource: (path, source, options) => discoverCSharpInSource(path, source, options),
  discoverInTree: (files, options) => discoverCSharpAdapterInTree(files, options),
  screen: (source) => checkCSharpPurity(source),
  extract: (source) => extractCSharpAssumptions(source),
  values: (source, options) => generateCSharpBattery(source, options ?? {}),
  batteryCap: BATTERY_CAP,
  execute: (source, cases, options) => executeCSharpAdapter(source, cases, options ?? {}),
  guard: (source, result, options) => suggestCSharpForResult(source, result, options ?? {}),
};
