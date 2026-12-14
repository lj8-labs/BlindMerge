// The Java language adapter's discovery and purity screen
// stages, in the shape src/language/adapter.js defines.
//
// This pack lands the two stages that exist for Java today:
//
//   - classify / discover: src/discovery/java.js, finding Java
//     methods in a file or a repo tree and classifying each one's
//     eligibility, on the Java parse tree.
//   - screen: src/runner/purity-java.js, the deterministic
//     purity screen over a single Java method's source.
//
// The Java adapter object itself is deliberately NOT assembled
// or registered in src/language/adapter.js yet, and this header
// records why, so the gap is a decision rather than an omission:
// registering an adapter makes adapterForFile route .java files
// to it (the PR changed-function finder already reads through
// the registry), and the adapter contract includes extract,
// values and execute stages that do not exist for Java until
// the extractor rule pack (card 167) and the harness generator
// (card 169) land. A half-registered adapter would claim Java
// files for stages that are not there. When those cards land,
// the adapter is assembled here from these bindings plus theirs
// and added to the registry in the same change, the way the
// TypeScript pack (src/language/typescript.js) registered its
// adapter once every stage it delegates to existed.

export {
  JAVA_EXTENSIONS,
  classifyJavaPath,
  discoverJavaInSource,
  discoverJavaInTree,
} from "../discovery/java.js";
export { checkJavaPurity as screenJava } from "../runner/purity-java.js";
