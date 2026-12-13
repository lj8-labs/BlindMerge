// The Python language adapter's discovery and purity screen
// stages, in the shape src/language/adapter.js defines.
//
// This pack lands the two stages that exist for Python today:
//
//   - classify / discover: src/discovery/python.js, finding
//     Python functions in a file or a repo tree and classifying
//     each one's eligibility, on the Python parse tree.
//   - screen: src/runner/purity-python.js, the deterministic
//     purity screen over a single Python function's source.
//
// The runner shim pack (card 170) has since landed the other
// three stages that exist for Python today:
//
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
// registry), and the adapter contract includes an extract stage
// that does not exist for Python until the extractor rule pack
// (card 174) lands. A half-registered adapter would claim Python
// files for a stage that is not there. When card 174 lands, the
// adapter is assembled here from these bindings plus its
// extractor and added to the registry in the same change, the
// way the TypeScript pack (src/language/typescript.js)
// registered its adapter once every stage it delegates to
// existed.

export {
  PYTHON_EXTENSIONS,
  classifyPythonPath,
  discoverPythonInSource,
  discoverPythonInTree,
} from "../discovery/python.js";
export { checkPythonPurity as screenPython } from "../runner/purity-python.js";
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
