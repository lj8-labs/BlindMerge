// The Python adapter: the language adapter interface's third
// implementation, registered after JavaScript and TypeScript.
//
// Every stage that exists for Python is assembled here:
//
//   - classify / discover: src/discovery/python.js, finding
//     Python functions in a file or a repo tree and classifying
//     each one's eligibility, on the Python parse tree.
//   - screen: src/runner/purity-python.js, the deterministic
//     purity screen over a single Python function's source.
//   - extract: src/extractor/extract-python.js, the assumption
//     extractor over the Python parse tree (the extractor rule
//     pack, card 174), returning the shared ExtractionResult
//     shape.
//   - values: src/battery/python.js, the standard battery in
//     Python's values, through the battery value mapping.
//   - execute: src/runner/python-sandbox.js over the runner shim
//     (src/runner/python-shim.py), one Python subprocess per
//     function on the shared wire protocol.
//   - guard: src/guard/python.js, the Python guard templates.
//
// Two stages need a thin wrapper to meet the adapter contract,
// and both wrappers are recorded here so they are not mistaken
// for stage behaviour:
//
//   - classifyPath: classifyPythonPath returns the category
//     string, or null for an in-scope file. The adapter contract
//     wants { inScope, category }, so the wrapper converts the
//     one shape to the other and changes nothing else.
//   - discoverInTree: discoverPythonInTree returns its own
//     accounting shape ({ functions, ineligible, skippedFiles,
//     summary }), where functions holds only the eligible
//     functions. The adapter contract, and the scan and PR check
//     layers that consume it, want the shape discoverInTree and
//     the TypeScript adapter return: every function in
//     functions, the eligible / ineligible split beside it, and
//     filesSkipped as { path, category }. The wrapper therefore
//     walks the tree itself, in the same way the TypeScript
//     adapter's walk does, delegating per-file discovery to
//     discoverPythonInSource and path classification to
//     classifyPythonPath. The direct discoverPythonInTree
//     export below is unchanged for its own callers and tests.
//
// Registration (card 203) is the integration step this file's
// header previously recorded as remaining: every stage existed,
// so the adapter is assembled here and added to ADAPTERS in
// src/language/adapter.js, the way the TypeScript pack
// registered its adapter once every stage it delegates to
// existed. Registering it makes adapterForFile route .py files
// to it, which unblocks the Python benchmark gate (card 184).

import {
  PYTHON_EXTENSIONS,
  classifyPythonPath,
  discoverPythonInSource,
} from "../discovery/python.js";
import { MAX_FILES_WALKED } from "../discovery/discover.js";
import { checkPythonPurity } from "../runner/purity-python.js";
import { extractPythonAssumptions } from "../extractor/extract-python.js";
import { runPythonCases } from "../runner/python-sandbox.js";
import { generatePythonBattery } from "../battery/python.js";
import { BATTERY_CAP } from "../battery/generate.js";
import { suggestPythonForResult } from "../guard/python.js";
import type { LanguageAdapter } from "./adapter.js";

export {
  PYTHON_EXTENSIONS,
  classifyPythonPath,
  discoverPythonInSource,
  discoverPythonInTree,
} from "../discovery/python.js";
export { checkPythonPurity as screenPython } from "../runner/purity-python.js";
export {
  extractPythonAssumptions as extractPython,
  extractAllPython,
} from "../extractor/extract-python.js";
export {
  runPythonCases as executePython,
  runPythonSingle,
} from "../runner/python-sandbox.js";
export {
  generatePythonBattery as valuesPython,
  runPythonBattery,
} from "../battery/python.js";
export {
  suggestPythonForResult as guardPython,
  coveredPythonGuardClasses,
} from "../guard/python.js";

// Whether a path is in Python's scan scope, in the adapter
// contract's shape: classifyPythonPath's category, or null and
// in scope when it returns null.
function classifyPythonAdapterPath(path: string): { inScope: boolean; category: string | null } {
  const category = classifyPythonPath(path);
  return { inScope: category === null, category };
}

// Discovery over a whole tree, in the adapter contract's shape
// (the same accounting shape the JavaScript and TypeScript
// adapters return), built from the Python per-file discovery
// and path classification.
function discoverPythonAdapterInTree(files: any, options: any = {}): any {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const walked = sorted.slice(0, MAX_FILES_WALKED);
  const filesNotWalked = sorted.length - walked.length;

  const functions: any[] = [];
  const filesSkipped: any[] = [];
  const anonymousByFile: Record<string, number> = {};
  let filesScanned = 0;

  for (const file of walked) {
    const classification = classifyPythonAdapterPath(file.path);
    if (!classification.inScope) {
      filesSkipped.push({ path: file.path, category: classification.category });
      continue;
    }
    filesScanned += 1;
    const found = discoverPythonInSource(file.path, file.source, options);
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

export const pythonAdapter: LanguageAdapter = {
  id: "python",
  extensions: PYTHON_EXTENSIONS,
  classifyPath: (path) => classifyPythonAdapterPath(path),
  discoverInSource: (path, source, options) => discoverPythonInSource(path, source, options),
  discoverInTree: (files, options) => discoverPythonAdapterInTree(files, options),
  screen: (source) => checkPythonPurity(source),
  extract: (source) => extractPythonAssumptions(source),
  values: (source, options) => generatePythonBattery(source, options ?? {}),
  batteryCap: BATTERY_CAP,
  execute: (source, cases, options) => runPythonCases(source, cases, options ?? {}),
  guard: (source, result, options) => suggestPythonForResult(source, result, options ?? {}),
};
