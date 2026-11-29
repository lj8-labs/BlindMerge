// Sandbox worker: one function call per worker, inside a fresh vm realm.
//
// Isolation notes:
// - The context is created from a null-prototype object, so the evaluated
//   code sees only its own realm's standard built-ins. There is no
//   require, no process, no host global object in that realm.
// - Nothing host-made crosses the boundary. Arguments arrive as JSON
//   text and are rebuilt inside the realm; the result leaves as JSON
//   text built inside the realm. With no host object inside, there is no
//   host prototype chain for evaluated code to climb.
// - The call itself runs through vm with a timeout, so a synchronous
//   runaway is interrupted here; the parent also holds a hard terminate
//   deadline and the worker runs under resource limits, so no single
//   call can outlive its bounds whatever it does.

import { parentPort, workerData } from "node:worker_threads";
import vm from "node:vm";

const { source, kind, name, argsJson, timeoutMs } = workerData;

// This program is evaluated inside the sandbox realm. It rebuilds the
// arguments, calls the function, and turns the outcome into JSON text.
const RUNNER_PROGRAM = `
"use strict";
const TAG = "__proveItType";
function revive(value) {
  if (Array.isArray(value)) return value.map(revive);
  if (value !== null && typeof value === "object") {
    if (typeof value[TAG] === "string") {
      if (value[TAG] === "undefined") return undefined;
      if (value[TAG] === "NaN") return NaN;
      if (value[TAG] === "Infinity") return Infinity;
      if (value[TAG] === "-Infinity") return -Infinity;
      if (value[TAG] === "bigint") return BigInt(value.value);
    }
    const out = {};
    for (const key of Object.keys(value)) out[key] = revive(value[key]);
    return out;
  }
  return value;
}
function encode(value, seen) {
  if (value === undefined) return { [TAG]: "undefined" };
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { [TAG]: "NaN" };
    if (value === Infinity) return { [TAG]: "Infinity" };
    if (value === -Infinity) return { [TAG]: "-Infinity" };
    return value;
  }
  if (typeof value === "bigint") return { [TAG]: "bigint", value: String(value) };
  if (typeof value === "function") return { [TAG]: "function" };
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return { [TAG]: "circular" };
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => encode(item, seen));
    const out = {};
    for (const key of Object.keys(value)) out[key] = encode(value[key], seen);
    return out;
  }
  return value;
}
const __args = revive(JSON.parse(__argsJson));
let __outcome;
try {
  const __value = __fn(...__args);
  if (__value !== null && (typeof __value === "object" || typeof __value === "function")
      && typeof __value.then === "function") {
    __outcome = { threw: true, errorName: "AsyncResult",
      errorMessage: "The function returned a promise, which this runner cannot judge." };
  } else {
    __outcome = { threw: false, resultJson: JSON.stringify(encode(__value, new Set())) };
  }
} catch (err) {
  __outcome = { threw: true,
    errorName: err && err.name ? String(err.name) : "Error",
    errorMessage: err && err.message ? String(err.message) : String(err) };
}
JSON.stringify(__outcome);
`;

function definitionProgram() {
  if (kind === "declaration") return `${source}\n;__fn = ${name};`;
  if (kind === "bound") return `${source}\n;__fn = ${name};`;
  return `;__fn = (${source});`;
}

let outcome;
try {
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });
  // Realm-local slots the runner program reads. Both are primitives
  // created here as strings, never host objects.
  sandbox.__argsJson = argsJson;
  new vm.Script(definitionProgram(), { filename: "submitted-function.js" })
    .runInContext(context, { timeout: timeoutMs });
  outcome = JSON.parse(
    new vm.Script(RUNNER_PROGRAM, { filename: "runner.js" })
      .runInContext(context, { timeout: timeoutMs }),
  );
} catch (err) {
  outcome = {
    threw: true,
    errorName: err && err.name ? String(err.name) : "Error",
    errorMessage: err && err.message ? String(err.message) : String(err),
    vmTimeout: Boolean(err && err.code === "ERR_SCRIPT_EXECUTION_TIMEOUT"),
  };
}

parentPort.postMessage(outcome);
