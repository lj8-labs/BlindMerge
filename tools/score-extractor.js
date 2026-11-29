// Score-extractor — run the assumption extractor over a module of
// functions and write the result as harness claims.
//
//   node tools/score-extractor.js <functions.js> [claims-out.json]
//
// The output shape is the one the precision harness scores:
// { "claims": [ { "function": ..., "inputClass": ... }, ... ] }.
// With no output path the claims JSON goes to stdout and the
// per-function listing goes to stderr, so the two never mix.
//
// Builder agent

import { readFileSync, writeFileSync } from "node:fs";
import { extractAll, toHarnessClaims } from "../src/extractor/extract.js";

const [, , inputPath, outputPath] = process.argv;
if (!inputPath) {
  console.error("usage: node tools/score-extractor.js <functions.js> [claims-out.json]");
  process.exit(2);
}

const source = readFileSync(inputPath, "utf8");
const results = extractAll(source);
for (const result of results) {
  if (!result.testable) {
    console.error(`${result.functionName}: can't test this yet (${result.rejectionCode})`);
  } else if (result.assumptions.length === 0) {
    console.error(`${result.functionName}: no assumptions listed`);
  } else {
    console.error(`${result.functionName}: ${result.assumptions.map((a) => a.inputClass).join(", ")}`);
  }
}
const payload = JSON.stringify({ extractor: "deterministic-assumption-extractor", claims: toHarnessClaims(results) }, null, 2) + "\n";
if (outputPath) writeFileSync(outputPath, payload);
else process.stdout.write(payload);
