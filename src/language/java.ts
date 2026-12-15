// The Java adapter: the language adapter interface's fifth
// implementation, registered after JavaScript, TypeScript,
// Python and C#.
//
// Every stage that exists for Java is assembled here:
//
//   - classify / discover: src/discovery/java.js, finding
//     Java methods in a file or a repo tree and classifying
//     each one's eligibility, on the Java parse tree.
//   - screen: src/runner/purity-java.js, the deterministic
//     purity screen over a single Java method's source.
//   - extract: src/extractor/extract-java.js, the
//     deterministic assumption extractor over a single Java
//     method's source, on the same parse tree.
//   - values: src/battery/java.js, the standard battery in
//     Java's values, generated from each parameter's declared
//     type (the Java battery's own header records the table).
//   - execute: src/runner/java.js, the Java harness runner:
//     the source is compiled once with the JDK and run as a
//     separate process, cases crossing as JSON lines in the
//     shared tagged encoding.
//   - guard: src/guard/java.js, the Java guard templates.
//
// Three stages need a thin wrapper to meet the adapter
// contract, and all three wrappers are recorded here so they
// are not mistaken for stage behaviour:
//
//   - classifyPath: classifyJavaPath returns the category
//     string, or null for an in-scope file. The adapter
//     contract wants { inScope, category }, so the wrapper
//     converts the one shape to the other and changes nothing
//     else.
//   - discoverInTree: discoverJavaInTree returns its own
//     accounting shape ({ functions, ineligible, skippedFiles,
//     summary }), where functions holds only the eligible
//     methods. The adapter contract, and the scan and PR check
//     layers that consume it, want the shape the other
//     adapters return: every function in functions, the
//     eligible / ineligible split beside it, and filesSkipped
//     as { path, category }. The wrapper therefore walks the
//     tree itself, in the same way the Python adapter's walk
//     does, delegating per-file discovery to
//     discoverJavaInSource and path classification to
//     classifyJavaPath. The direct discoverJavaInTree export
//     below is unchanged for its own callers and tests.
//   - execute: runJavaCases names the method it runs
//     explicitly, where the adapter contract's execute
//     receives only the execution source. The wrapper reads
//     the name from the purity screen's analysis of that
//     source (the execution source's first method is the one
//     under test: buildExecutionSource puts the target first),
//     the same derivation runPythonCases performs for Python,
//     and hands source, name and cases to the harness runner
//     unchanged. A source the screen turns away lands as the
//     rejected result the Python runner returns for the same
//     refusal.
//
// Registration (card 207) is the integration step this file's
// header previously recorded as remaining: every stage now
// exists, so the adapter is assembled here and added to
// ADAPTERS in src/language/adapter.js, the way the Python and
// C# packs registered their adapters once every stage they
// delegate to existed. Registering it makes adapterForFile
// route .java files to it, which unblocks the Java benchmark
// gate (card 182): the gate's own measurements
// (extractor-direct 30/30 at 100% precision, the harness
// reproducing the locked corpus outcomes) were already on
// record, and registration is the step that lets the full
// pipeline run them through the adapter.

import {
  JAVA_EXTENSIONS,
  classifyJavaPath,
  discoverJavaInSource,
} from "../discovery/java.js";
import { MAX_FILES_WALKED } from "../discovery/discover.js";
import { checkJavaPurity } from "../runner/purity-java.js";
import { extractJavaAssumptions } from "../extractor/extract-java.js";
import { runJavaCases } from "../runner/java.js";
import type { JavaRunOptions } from "../runner/java.js";
import { generateJavaBattery } from "../battery/java.js";
import { BATTERY_CAP } from "../battery/generate.js";
import { suggestJavaForResult } from "../guard/java.js";
import type { FunctionResult, RunnerCase } from "../runner/sandbox.js";
import type { LanguageAdapter } from "./adapter.js";

export {
  JAVA_EXTENSIONS,
  classifyJavaPath,
  discoverJavaInSource,
  discoverJavaInTree,
} from "../discovery/java.js";
export { checkJavaPurity as screenJava } from "../runner/purity-java.js";
export {
  extractJavaAssumptions as extractJava,
  extractAllJava,
} from "../extractor/extract-java.js";
export {
  runJavaCases as executeJava,
  runJavaSingle,
} from "../runner/java.js";
export {
  generateJavaBattery as valuesJava,
  runJavaBattery,
} from "../battery/java.js";
export {
  suggestJavaForResult as guardJava,
  coveredJavaGuardClasses,
} from "../guard/java.js";

// Whether a path is in Java's scan scope, in the adapter
// contract's shape: classifyJavaPath's category, or null and
// in scope when it returns null.
function classifyJavaAdapterPath(path: string): { inScope: boolean; category: string | null } {
  const category = classifyJavaPath(path);
  return { inScope: category === null, category };
}

// Discovery over a whole tree, in the adapter contract's
// shape (the same accounting shape the JavaScript, TypeScript,
// Python and C# adapters return), built from the Java per-file
// discovery and path classification.
function discoverJavaAdapterInTree(files: any, options: any = {}): any {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const walked = sorted.slice(0, MAX_FILES_WALKED);
  const filesNotWalked = sorted.length - walked.length;

  const functions: any[] = [];
  const filesSkipped: any[] = [];
  const anonymousByFile: Record<string, number> = {};
  let filesScanned = 0;

  for (const file of walked) {
    const classification = classifyJavaAdapterPath(file.path);
    if (!classification.inScope) {
      filesSkipped.push({ path: file.path, category: classification.category });
      continue;
    }
    filesScanned += 1;
    const found = discoverJavaInSource(file.path, file.source, options);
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

// Execute cases against one Java method's execution source,
// through the harness runner: the method's name is read from
// the purity screen's analysis of the source, as the header
// records, and a source the screen turns away is rejected with
// the screen's own code and reason.
async function executeJavaAdapter(
  source: string,
  cases: RunnerCase[],
  options: JavaRunOptions = {},
): Promise<FunctionResult> {
  if (!Array.isArray(cases)) throw new TypeError("cases must be a list");
  const screen = checkJavaPurity(source);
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
  return runJavaCases(source, screen.name, cases, options);
}

export const javaAdapter: LanguageAdapter = {
  id: "java",
  extensions: JAVA_EXTENSIONS,
  classifyPath: (path) => classifyJavaAdapterPath(path),
  discoverInSource: (path, source, options) => discoverJavaInSource(path, source, options),
  discoverInTree: (files, options) => discoverJavaAdapterInTree(files, options),
  screen: (source) => checkJavaPurity(source),
  extract: (source) => extractJavaAssumptions(source),
  values: (source, options) => generateJavaBattery(source, options ?? {}),
  batteryCap: BATTERY_CAP,
  execute: (source, cases, options) => executeJavaAdapter(source, cases, options ?? {}),
  guard: (source, result, options) => suggestJavaForResult(source, result, options ?? {}),
};
