// Sandbox runner — the public surface of the BlindMerge engine core.
//
//   runSingle(source, args, options)  -> one row
//   runCases(source, cases, options)  -> a function result the wall renders
//
// A case is { id?, assumption?, args: [...], expected? }.
// A row is held when the call returns and, where the case supplies an
// expected value, the returned value matches it. A row breaks when the
// call throws, returns something else, runs past the hard time limit, or
// is stopped by the hard memory limit — limits always land as rows in
// the result, never as a crashed run.
//
// A function that fails the purity screen is not executed at all: the
// result carries the plain-language reason and no rows.
//
// Every case runs in its own worker thread with its own vm realm, so
// cases cannot see each other and a stopped case leaves nothing behind.

import { Worker } from "node:worker_threads";
import { checkPurity } from "./purity.js";
import type { SourceKind } from "./purity.js";
import { argsToJson, resultFromJson, formatValue, formatCall } from "./serialize.js";

// The runner's shapes. A case is one call to make; a row is the
// judged outcome of one case; a function result is the whole set of
// rows for one function, with the summary the wall states.
export interface RunOptions {
  timeoutMs?: number;
  memoryLimitMb?: number;
}

export interface RunnerCase {
  id?: string | null;
  assumption?: string;
  args?: unknown[];
  expected?: unknown;
}

export interface RunnerRow {
  caseId: string | null;
  assumption: string;
  input: string;
  status: "held" | "broke" | "rejected";
  outcome: string;
  output: string;
  value?: unknown;
  rejectionCode?: string;
}

export interface RunSummary {
  inputs: number;
  assumptionsTested: number;
  assumptionsHeld: number;
}

export interface FunctionResult {
  functionName: string | null;
  rejected: boolean;
  rejectionCode: string | null;
  rejectionReason: string | null;
  rows: RunnerRow[];
  summary: RunSummary;
}

// What the worker posts back (see worker.ts), plus the outcomes the
// parent itself produces when the worker never answers.
interface WorkerMessage {
  threw?: boolean;
  errorName?: string;
  errorMessage?: string;
  resultJson?: string;
  vmTimeout?: boolean;
}

type WorkerOutcome =
  | { kind: "timed-out" }
  | { kind: "limit-exceeded" }
  | { kind: "worker-error"; errorMessage: string }
  | { kind: "message"; message: WorkerMessage };

interface WorkerRequest {
  source: string;
  kind: SourceKind;
  name: string;
  args: unknown[];
  timeoutMs: number;
  memoryLimitMb: number;
}

export const DEFAULT_LIMITS = Object.freeze({
  timeoutMs: 1000,
  memoryLimitMb: 32,
});

const WORKER_URL = new URL("./worker.js", import.meta.url);

function valuesMatch(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (typeof actual === "number" && typeof expected === "number") {
    return Number.isNaN(actual) && Number.isNaN(expected);
  }
  if (actual === null || expected === null) return false;
  if (typeof actual !== "object" || typeof expected !== "object") return false;
  if (Array.isArray(actual) !== Array.isArray(expected)) return false;
  const actualRecord = actual as Record<string, unknown>;
  const expectedRecord = expected as Record<string, unknown>;
  const actualKeys = Object.keys(actualRecord);
  const expectedKeys = Object.keys(expectedRecord);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(actualRecord, key) && valuesMatch(actualRecord[key], expectedRecord[key]),
  );
}

function runInWorker({ source, kind, name, args, timeoutMs, memoryLimitMb }: WorkerRequest): Promise<WorkerOutcome> {
  return new Promise<WorkerOutcome>((resolve) => {
    const worker = new Worker(WORKER_URL, {
      workerData: {
        source,
        kind,
        name,
        argsJson: argsToJson(args),
        timeoutMs,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: memoryLimitMb,
        maxYoungGenerationSizeMb: Math.max(8, Math.floor(memoryLimitMb / 2)),
      },
    });

    let settled = false;
    const finish = (outcome: WorkerOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      worker.terminate().catch(() => {});
      resolve(outcome);
    };

    // Hard deadline: whatever the worker is doing — looping, allocating,
    // waiting on a promise that never settles — it is stopped here.
    const deadline = setTimeout(() => {
      finish({ kind: "timed-out" });
    }, timeoutMs + 250);

    worker.once("message", (message) => finish({ kind: "message", message }));
    worker.once("error", (err: Error) => {
      const text = err && err.message ? String(err.message) : String(err);
      finish({
        kind: /memory|heap|allocation/i.test(text) ? "limit-exceeded" : "worker-error",
        errorMessage: text,
      });
    });
    worker.once("exit", (code) => {
      if (code !== 0) finish({ kind: "limit-exceeded" });
    });
  });
}

function rowFromOutcome(testCase: RunnerCase, functionName: string, outcome: WorkerOutcome): RunnerRow {
  const base = {
    caseId: testCase.id ?? null,
    assumption: testCase.assumption ?? "",
    input: formatCall(functionName, testCase.args || []),
  };
  if (outcome.kind === "timed-out") {
    return { ...base, status: "broke", outcome: "timed-out", output: "timed out: stopped at the time limit" };
  }
  if (outcome.kind === "limit-exceeded") {
    return { ...base, status: "broke", outcome: "limit-exceeded", output: "stopped: it passed the memory limit" };
  }
  if (outcome.kind === "worker-error") {
    return { ...base, status: "broke", outcome: "errored", output: `stopped: ${outcome.errorMessage}` };
  }
  const message = outcome.message;
  if (message.vmTimeout) {
    return { ...base, status: "broke", outcome: "timed-out", output: "timed out: stopped at the time limit" };
  }
  if (message.threw) {
    return {
      ...base,
      status: "broke",
      outcome: "threw",
      output: `threw ${message.errorName}: ${message.errorMessage}`,
    };
  }
  const value = resultFromJson(message.resultJson!);
  const hasExpected = Object.prototype.hasOwnProperty.call(testCase, "expected");
  const held = !hasExpected || valuesMatch(value, testCase.expected);
  return {
    ...base,
    status: held ? "held" : "broke",
    outcome: held ? "returned" : "unexpected-output",
    output: formatValue(value),
    value,
  };
}

// Run one call. Never throws for a misbehaving function: every failure
// mode lands in the returned row. Throws only for a malformed request
// (no source, args not a list) — a caller bug, not a function result.
export async function runSingle(source: string, args: unknown[], options: RunOptions = {}): Promise<RunnerRow> {
  if (!Array.isArray(args)) throw new TypeError("args must be a list of arguments");
  const limits: { timeoutMs: number; memoryLimitMb: number } = { ...DEFAULT_LIMITS, ...options };
  const screen = checkPurity(source);
  if (!screen.ok) {
    return {
      caseId: null,
      assumption: "",
      input: "",
      status: "rejected",
      outcome: "rejected",
      output: screen.reason,
      rejectionCode: screen.code,
    };
  }
  const outcome = await runInWorker({
    source,
    kind: screen.kind,
    name: screen.name,
    args,
    timeoutMs: limits.timeoutMs,
    memoryLimitMb: limits.memoryLimitMb,
  });
  return rowFromOutcome({ args }, screen.name, outcome);
}

// Run a whole set of cases against one function, in the order given.
export async function runCases(source: string, cases: RunnerCase[], options: RunOptions = {}): Promise<FunctionResult> {
  if (!Array.isArray(cases)) throw new TypeError("cases must be a list");
  const limits: { timeoutMs: number; memoryLimitMb: number } = { ...DEFAULT_LIMITS, ...options };
  const screen = checkPurity(source);
  if (!screen.ok) {
    return {
      functionName: screen.name ?? null,
      rejected: true,
      rejectionCode: screen.code,
      rejectionReason: screen.reason,
      rows: [],
      summary: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0 },
    };
  }

  const rows: RunnerRow[] = [];
  for (const testCase of cases) {
    const outcome = await runInWorker({
      source,
      kind: screen.kind,
      name: screen.name,
      args: testCase.args || [],
      timeoutMs: limits.timeoutMs,
      memoryLimitMb: limits.memoryLimitMb,
    });
    rows.push(rowFromOutcome(testCase, screen.name, outcome));
  }

  // An assumption counts as held only when every row testing it held.
  const byAssumption = new Map<string, boolean>();
  for (const row of rows) {
    const key = row.caseId ?? row.assumption;
    const previous = byAssumption.get(key);
    byAssumption.set(key, previous === false ? false : row.status === "held");
  }
  const assumptionsHeld = [...byAssumption.values()].filter(Boolean).length;

  return {
    functionName: screen.name,
    rejected: false,
    rejectionCode: null,
    rejectionReason: null,
    rows,
    summary: {
      inputs: rows.length,
      assumptionsTested: byAssumption.size,
      assumptionsHeld,
    },
  };
}
