// The C# language adapter's discovery and purity screen
// stages, in the shape src/language/adapter.js defines.
//
// This pack lands the two stages that exist for C# today:
//
//   - classify / discover: src/discovery/csharp.js, finding C#
//     methods in a file or a repo tree and classifying each
//     one's eligibility, on the C# parse tree.
//   - screen: src/runner/purity-csharp.js, the deterministic
//     purity screen over a single C# method's source.
//
// The C# adapter object itself is deliberately NOT assembled or
// registered in src/language/adapter.js yet, and this header
// records why, so the gap is a decision rather than an omission:
// registering an adapter makes adapterForFile route .cs files
// to it (the PR changed-function finder already reads through
// the registry), and the adapter contract includes extract,
// values and execute stages that do not exist for C# until the
// C# extractor rule pack and the C# harness land (the harness
// follows the Java harness pattern, and its gate environment
// needs a .NET SDK 8 provisioned, which the scan workflow's
// toolchain setup already provides). A half-registered adapter
// would claim C# files for stages that are not there. When
// those cards land, the adapter is assembled here from these
// bindings plus theirs and added to the registry in the same
// change, the way the TypeScript pack
// (src/language/typescript.js) registered its adapter once
// every stage it delegates to existed.

export {
  CSHARP_EXTENSIONS,
  classifyCSharpPath,
  discoverCSharpInSource,
  discoverCSharpInTree,
} from "../discovery/csharp.js";
export { checkCSharpPurity as screenCSharp } from "../runner/purity-csharp.js";
