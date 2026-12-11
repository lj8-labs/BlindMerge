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
// - The realm is stripped of the non-pure capabilities (clock, output,
//   timers, network, page access, WebAssembly, and randomness) before
//   the submitted function is defined, so a spelling the text screen
//   cannot see still finds nothing to use.
// - The call itself runs through vm with a timeout, so a synchronous
//   runaway is interrupted here; the parent also holds a hard terminate
//   deadline and the worker runs under resource limits, so no single
//   call can outlive its bounds whatever it does.

import { parentPort, workerData } from "node:worker_threads";
import vm from "node:vm";
import type { SourceKind } from "./purity.js";

// What the parent hands this worker (see runInWorker in sandbox.ts):
// the submitted source, the shape the purity screen found, the
// function's name, the arguments as serialised JSON text, and the
// in-realm timeout.
interface WorkerData {
  source: string;
  kind: SourceKind;
  name: string;
  argsJson: string;
  timeoutMs: number;
}

// The outcome the worker posts back: a result as JSON text, or a
// throw with the error's name and message. vmTimeout marks an
// in-realm timeout the parent reports as a timed-out row.
interface WorkerOutcome {
  threw: boolean;
  errorName?: string;
  errorMessage?: string;
  resultJson?: string;
  vmTimeout?: boolean;
}

const { source, kind, name, argsJson, timeoutMs } = workerData as WorkerData;

// This program is evaluated inside the sandbox realm. It rebuilds the
// arguments, calls the function, and turns the outcome into JSON text.
// The whole program runs inside one function scope: top-level const
// declarations persist across scripts in a vm context, so names the
// runner keeps for itself (TAG, setOwn, revive, encode) would collide
// with the same names declared by the submitted source, and the
// runner would fail to compile for every call. Inside the scope, the
// runner's names are its own, whatever the submitted code declares.
const RUNNER_PROGRAM = `
(() => {
"use strict";
const TAG = "__blindMergeType";
function setOwn(obj, key, val) {
  // Plain assignment would send a "__proto__" key to the prototype
  // instead of holding it as data, and the key would silently vanish.
  Object.defineProperty(obj, key, {
    value: val, enumerable: true, writable: true, configurable: true,
  });
}
function revive(value) {
  if (Array.isArray(value)) return value.map(revive);
  if (value !== null && typeof value === "object") {
    if (typeof value[TAG] === "string") {
      if (value[TAG] === "undefined") return undefined;
      if (value[TAG] === "NaN") return NaN;
      if (value[TAG] === "Infinity") return Infinity;
      if (value[TAG] === "-Infinity") return -Infinity;
      if (value[TAG] === "bigint") return BigInt(value.value);
      if (value[TAG] === "symbol") return Symbol(value.value);
      if (value[TAG] === "symbol-for") return Symbol.for(value.value);
    }
    const out = {};
    for (const key of Object.keys(value)) setOwn(out, key, revive(value[key]));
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
  if (typeof value === "symbol") {
    const registeredKey = Symbol.keyFor(value);
    if (registeredKey !== undefined) return { [TAG]: "symbol-for", value: registeredKey };
    return { [TAG]: "symbol", value: value.description ?? "" };
  }
  if (typeof value === "function") return { [TAG]: "function" };
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return { [TAG]: "circular" };
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => encode(item, seen));
    const out = {};
    for (const key of Object.keys(value)) setOwn(out, key, encode(value[key], seen));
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
    const resultJson = JSON.stringify(encode(__value, new Set()));
    if (typeof resultJson !== "string") {
      // encode covers every value shape the runner can meet; if a
      // future shape ever slips through, the outcome is a threw row,
      // never an exception out of the runner.
      throw new TypeError("The returned value could not be turned into a result row.");
    }
    __outcome = { threw: false, resultJson };
  }
} catch (err) {
  __outcome = { threw: true,
    errorName: err && err.name ? String(err.name) : "Error",
    errorMessage: err && err.message ? String(err.message) : String(err) };
}
return JSON.stringify(__outcome);
})()
`;

// This program runs inside the realm before the submitted function is
// defined. The purity screen turns the non-pure capabilities away by
// name, but a name can be assembled at run time from pieces of text,
// leaving no whole name in the source for a text screen to see. So the
// realm itself is stripped of the same capabilities: whatever spelling
// reaches for them, there is nothing there to reach. WebAssembly goes
// with them — a pure function over plain values has no need to compile
// anything, and the context already refuses wasm code generation. Intl
// goes with them too: it lives inside the realm as a language built-in
// rather than a host global, and its date and time formatting reads
// the wall clock, so an assembled name must find nothing there either.
const HARDEN_PROGRAM = `
"use strict";
try {
  Math.random = function () {
    throw new Error("Math.random is not available inside the sandbox.");
  };
} catch {}
for (const name of [
  "Date", "Intl", "console", "WebAssembly",
  "setTimeout", "setInterval", "setImmediate", "queueMicrotask",
  "fetch", "XMLHttpRequest", "WebSocket", "EventSource",
  "document", "window", "localStorage", "sessionStorage",
  "navigator", "location", "alert", "require", "process", "Buffer",
]) {
  try { globalThis[name] = undefined; } catch {}
}
`;

function definitionProgram(): string {
  if (kind === "declaration") return `${source}\n;__fn = ${name};`;
  if (kind === "bound") return `${source}\n;__fn = ${name};`;
  return `;__fn = (${source});`;
}

let outcome: WorkerOutcome;
try {
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });
  // Realm-local slots the runner program reads. Both are primitives
  // created here as strings, never host objects.
  sandbox.__argsJson = argsJson;
  new vm.Script(HARDEN_PROGRAM, { filename: "harden-realm.js" })
    .runInContext(context, { timeout: timeoutMs });
  new vm.Script(definitionProgram(), { filename: "submitted-function.js" })
    .runInContext(context, { timeout: timeoutMs });
  outcome = JSON.parse(
    new vm.Script(RUNNER_PROGRAM, { filename: "runner.js" })
      .runInContext(context, { timeout: timeoutMs }),
  );
} catch (err) {
  // A caught value here can be anything the evaluated code or the vm
  // produced, not necessarily an Error; it is read by duck-typing,
  // exactly as the outcome fields below state.
  const failure = err as { name?: unknown; message?: unknown; code?: unknown } | null | undefined;
  outcome = {
    threw: true,
    errorName: failure && failure.name ? String(failure.name) : "Error",
    errorMessage: failure && failure.message ? String(failure.message) : String(err),
    vmTimeout: Boolean(failure && failure.code === "ERR_SCRIPT_EXECUTION_TIMEOUT"),
  };
}

// This module only ever runs as a worker thread, where parentPort is
// always present.
parentPort!.postMessage(outcome);
