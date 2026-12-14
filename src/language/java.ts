// The Java language adapter's discovery, purity screen and
// extract stages, in the shape src/language/adapter.js defines.
//
// This module lands the stages that exist for Java today:
//
//   - classify / discover: src/discovery/java.js, finding Java
//     methods in a file or a repo tree and classifying each one's
//     eligibility, on the Java parse tree.
//   - screen: src/runner/purity-java.js, the deterministic
//     purity screen over a single Java method's source.
//   - extract: src/extractor/extract-java.js, the deterministic
//     assumption extractor over a single Java method's source,
//     on the same parse tree.
//
// The Java adapter object itself is deliberately NOT assembled
// or registered in src/language/adapter.js yet, and this header
// records why, so the gap is a decision rather than an omission:
// registering an adapter makes adapterForFile route .java files
// to it (the PR changed-function finder already reads through
// the registry), and the adapter contract includes values and
// execute stages that are not wired for Java yet. The harness
// execution engine exists (src/runner/java.js) but is not bound
// as the adapter's execute stage, and there is no Java values
// stage. A half-registered adapter would claim Java files for
// stages that are not there. When those stages land, the
// adapter is assembled here from these bindings plus theirs and
// added to the registry in the same change, the way the
// TypeScript pack (src/language/typescript.js) registered its
// adapter once every stage it delegates to existed.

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
