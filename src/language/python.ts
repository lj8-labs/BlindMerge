// The Python language adapter's stages, in the shape
// src/language/adapter.js defines.
//
// Every stage that exists for Python today is exported here:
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
// The Python adapter object itself is deliberately NOT assembled
// or registered in src/language/adapter.js yet, and this header
// records why, so the gap is a decision rather than an omission:
// registering an adapter makes adapterForFile route .py files to
// it (the PR changed-function finder already reads through the
// registry). Every stage the adapter contract needs now exists,
// so assembling the adapter here and adding it to the registry
// is the one remaining integration step, to land as its own
// change rather than inside the merge of the two packs that
// built the stages, the way the TypeScript pack
// (src/language/typescript.js) registered its adapter once every
// stage it delegates to existed.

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
