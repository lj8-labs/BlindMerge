// The language adapter interface: the one internal contract
// every supported language plugs into, with JavaScript as its
// first implementation (src/language/javascript.js).
//
// The shape follows the universal language support investigation
// (~/workspace/blindmerge/universal-language-support.md): one
// engine, one adapter per language, and the layers above the
// engine consume adapters rather than naming a language. That
// routing covers the scan layer, the PR check and the PR
// changed-function finder, which picks its adapter per file by
// extension. One discovery consumer still calls the engine
// directly: the wall session's tree walk (src/wall/actions.ts),
// because a whole-tree walk has no single adapter once a tree
// can mix languages; its per-language routing is recorded
// follow-up work on the adapter card, to land with the first
// language whose walls need it. An adapter carries the six
// stages a language genuinely differs in:
//
//   discover  find the language's functions in a file or a tree
//             and classify each one eligible or not, with the
//             reason. Path classification (which files are in
//             scope at all) travels with it.
//   screen    the purity screen: can this function's source be
//             tested at all, judged by the language's own rules.
//   extract   list the assumptions the function's code makes,
//             in the shared assumption shape every language's
//             results are reported in.
//   values    turn the function's parameters into the battery of
//             concrete inputs it is tested against (the battery
//             generator: the standard kinds and the targeted
//             inputs for the extracted assumptions, in the
//             language's own values). batteryCap is the
//             per-function bound this stage works to.
//             Recorded choice: the investigation sketched this
//             stage as a per-language value table feeding one
//             shared generator. Generation sits per adapter
//             here, because generation reads the language's own
//             body shapes (the array-element reads the battery
//             builds probes from), not only its values. The
//             first later language cards may revisit that split
//             deliberately; it is a choice they meet here, not
//             one they inherit silently.
//   execute   run the battery against the function and record
//             the per-input outcome, in the shared result shape.
//             The execution source execute receives is assembled
//             by the scan layer (buildExecutionSource in
//             src/scan/scan.ts) and is JavaScript-shaped today.
//             A language that assembles its execution source
//             differently is expected to grow this interface a
//             stage for that assembly; the extension is planned
//             for here, not yet built.
//   guard     for a result whose assumptions did not all hold,
//             suggest the language's guard lines for the broke
//             assumptions, as text only.
//
// The stage result shapes are the engine's existing ones: an
// adapter returns exactly what the corresponding engine module
// returns today, so a result produced through an adapter is the
// same object the direct path produces. Discovery records stay
// the engine's plain-object shapes; the later language cards
// (TypeScript, Python, Java, C#, C, C++) implement this same
// interface against their own parsers, rule packs and runners.
//
// Adding a language means adding one adapter and registering it
// in ADAPTERS below. Nothing else in the engine changes, beyond
// the wall routing recorded above.

import type { PurityResult } from "../runner/purity.js";
import type { ExtractionResult } from "../extractor/extract.js";
import type { Battery, GenerateOptions } from "../battery/generate.js";
import type { FunctionResult, RunOptions, RunnerCase } from "../runner/sandbox.js";
import type { SuggestOptions, SuggestResult } from "../guard/suggest.js";
import { javascriptAdapter } from "./javascript.js";
import { typescriptAdapter } from "./typescript.js";
import { pythonAdapter } from "./python.js";
import { csharpAdapter } from "./csharp.js";
import { javaAdapter } from "./java.js";

export interface LanguageAdapter {
  // The adapter's stable name, as used in results and reports
  // ("javascript").
  id: string;
  // The file extensions this language's sources carry, lower
  // case, dot included ([".js", ".mjs", ".cjs"]).
  extensions: readonly string[];
  // Whether a path is in this language's scan scope, and when it
  // is not, the plain-language category it was skipped under.
  classifyPath(path: string): { inScope: boolean; category: string | null };
  // Discovery over one file's source, and over a whole tree of
  // [{ path, source }]. The records are the engine's discovery
  // shapes (see src/discovery/discover.js).
  discoverInSource(path: string, source: string, options?: any): any;
  discoverInTree(files: any, options?: any): any;
  // The purity screen over one function's own source.
  screen(source: string): PurityResult;
  // The assumptions one function's source makes.
  extract(source: string): ExtractionResult;
  // The battery of inputs for one function: the values stage.
  values(source: string, options?: GenerateOptions): Battery;
  // The per-function battery bound the values stage works to.
  batteryCap: number;
  // Execute cases against one function's execution source.
  execute(source: string, cases: RunnerCase[], options?: RunOptions): Promise<FunctionResult>;
  // Guard suggestions for a completed run's broke assumptions.
  guard(source: string, result: FunctionResult, options?: SuggestOptions): SuggestResult;
}

// Every registered adapter, in the order adapterForFile tries
// them. One entry per supported language; today that is
// JavaScript, TypeScript, Python, C# and Java. No two adapters
// claim the same extension, so the order never decides a
// file's language.
const ADAPTERS: readonly LanguageAdapter[] = [
  javascriptAdapter, typescriptAdapter, pythonAdapter, csharpAdapter, javaAdapter,
];

// The adapter consumers use when a run names none: the first
// registered language, JavaScript. A scan or PR check run still
// runs through one adapter, so a TypeScript tree is tested by
// naming the TypeScript adapter; the changed-function finder
// routes per file and needs no naming.
export const defaultAdapter: LanguageAdapter = javascriptAdapter;

// The registered adapters, in registration order.
export function registeredAdapters(): readonly LanguageAdapter[] {
  return ADAPTERS;
}

// The adapter registered under an id, or null when no language
// is registered under it.
export function adapterForId(id: string): LanguageAdapter | null {
  return ADAPTERS.find((adapter) => adapter.id === id) ?? null;
}

// The adapter for the language a file is written in, chosen by
// its extension, or null when no registered language claims it.
// This answers which language a file is in, nothing more: an
// adapter's classifyPath still decides whether the file is in
// scan scope (a minified .js file is JavaScript, and out of
// scope).
export function adapterForFile(path: string): LanguageAdapter | null {
  const base = (path.split("\\").join("/").split("/").pop() ?? "").toLowerCase();
  for (const adapter of ADAPTERS) {
    if (adapter.extensions.some((ext) => base.endsWith(ext))) return adapter;
  }
  return null;
}
