// The JavaScript adapter: the language adapter interface's
// first implementation, and the only one registered today.
//
// Every stage delegates to the engine module that already does
// the work, with no behaviour change: discovery and its path
// classification (src/discovery/discover.js), the purity screen
// (src/runner/purity.js), the assumption extractor
// (src/extractor/extract.js), the battery generator
// (src/battery/generate.js), the sandbox runner
// (src/runner/sandbox.js) and the guard suggester
// (src/guard/suggest.js). The adapter exists so the scan and PR
// layers consume a language through the interface, not so any
// stage's behaviour moves: a result produced through this
// adapter is the result the direct calls produce, which the
// adapter equivalence test (test/language.test.js) pins.

import {
  classifyPath,
  discoverInSource,
  discoverInTree,
  IN_SCOPE_EXTENSIONS,
} from "../discovery/discover.js";
import { checkPurity } from "../runner/purity.js";
import { extractAssumptions } from "../extractor/extract.js";
import { generateBattery, BATTERY_CAP } from "../battery/generate.js";
import { runCases } from "../runner/sandbox.js";
import { suggestForResult } from "../guard/suggest.js";
import type { LanguageAdapter } from "./adapter.js";

export const javascriptAdapter: LanguageAdapter = {
  id: "javascript",
  extensions: IN_SCOPE_EXTENSIONS,
  classifyPath: (path) => classifyPath(path),
  discoverInSource: (path, source, options) => discoverInSource(path, source, options),
  discoverInTree: (files, options) => discoverInTree(files, options),
  screen: (source) => checkPurity(source),
  extract: (source) => extractAssumptions(source),
  values: (source, options) => generateBattery(source, options),
  batteryCap: BATTERY_CAP,
  execute: (source, cases, options) => runCases(source, cases, options),
  guard: (source, result, options) => suggestForResult(source, result, options),
};
