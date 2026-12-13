// Python sandbox runner: the TypeScript side of the Python
// runner shim (src/runner/python-shim.py), with the same public
// surface and result shapes as the JavaScript sandbox runner
// (src/runner/sandbox.ts):
//
//   runPythonSingle(source, args, options)  -> one row
//   runPythonCases(source, cases, options)  -> a function result
//
// The differences from the JavaScript runner are the ones the
// universal language support investigation requires. Execution
// is one Python subprocess per function, not one worker per
// case: the shim defines the function once and calls it once
// per case, in the order the cases arrive, which is what makes
// Python's own state semantics (a mutable default argument
// above all) come out exactly as Python defines them. The
// parent holds a hard kill deadline over the whole batch, and
// the shim holds a per-case timer inside it, so a case that
// overruns lands as a timed-out row and the batch continues.
// And there is a fourth outcome beside held, broke and
// rejected: could-not-run, for failures at the execution
// boundary itself (a value the wire cannot carry, a call Python
// refuses to bind). A could-not-run row carries status
// "rejected" with its own outcome and rejection code, and it is
// kept out of the held accounting entirely: it moves neither
// the held count nor the tested count, so it can never read as
// a wrong green or cry wolf as a break. The rows themselves
// stay on the wall, with their reason.
//
// A function that fails the Python purity screen
// (src/runner/purity-python.ts) is not executed at all: the
// result carries the plain-language reason and no rows, exactly
// as the JavaScript runner answers its screen.

import { spawn } from "node:child_process";
import * as os from "node:os";
import { checkPythonPurity } from "./purity-python.js";
import { formatCall, formatValue } from "./serialize.js";
import {
  PythonValueError,
  decodePythonValue,
  encodePythonValue,
  type PythonEncodedValue,
} from "./python-values.js";
import type {
  FunctionResult,
  RunOptions,
  RunnerCase,
  RunnerRow,
} from "./sandbox.js";
import { DEFAULT_LIMITS } from "./sandbox.js";

export interface PythonRunOptions extends RunOptions {
  // The interpreter to spawn. Defaults to "python3" on the
  // PATH; the scan workflow's runners and this machine both
  // carry Python 3.12.
  pythonPath?: string;
}

// One row as the shim reports it (see python-shim.py).
interface ShimRow {
  status: "returned" | "threw" | "timed-out" | "limit-exceeded" | "could-not-run";
  result?: PythonEncodedValue;
  errorName?: string;
  errorMessage?: string;
  reason?: string;
}

const SHIM_URL = new URL("./python-shim.py", import.meta.url);

// The interpreter's own baseline, added to the caller's memory
// limit before it reaches the shim as an address-space limit: a
// heap limit written for the JavaScript worker cannot be read
// literally by a process that has to load an interpreter first.
const INTERPRETER_BASELINE_MB = 512;

// Startup and per-case slack in the parent's kill deadline, on
// top of the per-case time limits themselves.
const STARTUP_SLACK_MS = 5000;
const PER_CASE_SLACK_MS = 500;

function valuesMatch(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (typeof actual === "number" && typeof expected === "number") {
    return Number.isNaN(actual) && Number.isNaN(expected);
  }
  if (actual instanceof Date || expected instanceof Date) {
    return (
      actual instanceof Date &&
      expected instanceof Date &&
      actual.getTime() === expected.getTime()
    );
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

function couldNotRunRow(testCase: RunnerCase, functionName: string, reason: string): RunnerRow {
  return {
    caseId: testCase.id ?? null,
    assumption: testCase.assumption ?? "",
    input: formatCall(functionName, testCase.args || []),
    status: "rejected",
    outcome: "could-not-run",
    output: `could not run: ${reason}`,
    rejectionCode: "could-not-run",
  };
}

function rowFromShimRow(testCase: RunnerCase, functionName: string, shimRow: ShimRow): RunnerRow {
  const base = {
    caseId: testCase.id ?? null,
    assumption: testCase.assumption ?? "",
    input: formatCall(functionName, testCase.args || []),
  };
  switch (shimRow.status) {
    case "timed-out":
      return { ...base, status: "broke", outcome: "timed-out", output: "timed out: stopped at the time limit" };
    case "limit-exceeded":
      return { ...base, status: "broke", outcome: "limit-exceeded", output: "stopped: it passed the memory limit" };
    case "could-not-run":
      return couldNotRunRow(testCase, functionName, shimRow.reason ?? "the case could not be run");
    case "threw":
      return {
        ...base,
        status: "broke",
        outcome: "threw",
        output: `threw ${shimRow.errorName}: ${shimRow.errorMessage}`,
      };
    case "returned": {
      const value = decodePythonValue(shimRow.result);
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
  }
}

// Run one batch of already-encoded cases in one shim process.
// Rows come back in case order; cases the process never answered
// (it died, or the kill deadline stopped it) are filled in by
// the caller-visible fallback at the end: the memory limit when
// the shim's own error text names it, the time limit when the
// deadline fired, an error row otherwise.
async function runBatchInShim(
  source: string,
  name: string,
  batch: Array<{ testCase: RunnerCase; encodedArgs: PythonEncodedValue }>,
  limits: { timeoutMs: number; memoryLimitMb: number },
  pythonPath: string,
): Promise<RunnerRow[]> {
  const fallbackRows = (kind: "timed-out" | "limit-exceeded" | "errored", detail: string): RunnerRow[] =>
    batch.map(({ testCase }) => {
      const base = {
        caseId: testCase.id ?? null,
        assumption: testCase.assumption ?? "",
        input: formatCall(name, testCase.args || []),
      };
      if (kind === "timed-out") {
        return { ...base, status: "broke" as const, outcome: "timed-out", output: "timed out: stopped at the time limit" };
      }
      if (kind === "limit-exceeded") {
        return { ...base, status: "broke" as const, outcome: "limit-exceeded", output: "stopped: it passed the memory limit" };
      }
      return { ...base, status: "broke" as const, outcome: "errored", output: `stopped: ${detail}` };
    });

  return new Promise<RunnerRow[]>((resolve) => {
    let child;
    try {
      child = spawn(pythonPath, [SHIM_URL.pathname, String(limits.memoryLimitMb + INTERPRETER_BASELINE_MB)], {
        cwd: os.tmpdir(),
        env: {
          PATH: process.env.PATH ?? "",
          LANG: process.env.LANG ?? "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONIOENCODING: "utf-8",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve(fallbackRows("errored", err instanceof Error ? err.message : String(err)));
      return;
    }

    let settled = false;
    let stdout = "";
    let stderr = "";
    let deadlineFired = false;
    const deadlineMs =
      STARTUP_SLACK_MS + batch.length * (limits.timeoutMs + PER_CASE_SLACK_MS) + 2000;
    const deadline = setTimeout(() => {
      deadlineFired = true;
      child.kill("SIGKILL");
    }, deadlineMs);

    const finish = (rows: RunnerRow[]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(rows);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (err: Error) => {
      finish(fallbackRows("errored", err.message));
    });
    child.once("close", () => {
      const line = stdout.split("\n").find((entry) => entry.trim() !== "");
      let shimRows: ShimRow[] | null = null;
      if (line) {
        try {
          const parsed = JSON.parse(line) as { rows?: ShimRow[] };
          if (Array.isArray(parsed.rows)) shimRows = parsed.rows;
        } catch {
          shimRows = null;
        }
      }
      if (shimRows && shimRows.length === batch.length) {
        finish(batch.map(({ testCase }, index) => rowFromShimRow(testCase, name, shimRows![index])));
        return;
      }
      if (deadlineFired) {
        finish(fallbackRows("timed-out", ""));
        return;
      }
      if (/MemoryError/.test(stderr)) {
        finish(fallbackRows("limit-exceeded", ""));
        return;
      }
      const detail = stderr.trim().split("\n").pop() || "the Python runner stopped without answering";
      finish(fallbackRows("errored", detail));
    });

    const request = JSON.stringify({
      source,
      name,
      timeoutMs: limits.timeoutMs,
      cases: batch.map(({ encodedArgs }) => ({ args: encodedArgs })),
    });
    child.stdin.on("error", () => {});
    child.stdin.write(request + "\n");
    child.stdin.end();
  });
}

// Run one call against a Python function. Never throws for a
// misbehaving function: every failure mode lands in the returned
// row. Throws only for a malformed request, as the JavaScript
// runner does.
export async function runPythonSingle(
  source: string,
  args: unknown[],
  options: PythonRunOptions = {},
): Promise<RunnerRow> {
  if (!Array.isArray(args)) throw new TypeError("args must be a list of arguments");
  const result = await runPythonCases(source, [{ args }], options);
  if (result.rejected) {
    return {
      caseId: null,
      assumption: "",
      input: "",
      status: "rejected",
      outcome: "rejected",
      output: result.rejectionReason ?? "",
      rejectionCode: result.rejectionCode ?? undefined,
    };
  }
  return result.rows[0];
}

// Run a whole set of cases against one Python function, in the
// order given: order is part of a Python battery's meaning (see
// python-values.ts on the stateful caution), and the shim is
// fed the cases exactly as they arrive here.
export async function runPythonCases(
  source: string,
  cases: RunnerCase[],
  options: PythonRunOptions = {},
): Promise<FunctionResult> {
  if (!Array.isArray(cases)) throw new TypeError("cases must be a list");
  const limits: { timeoutMs: number; memoryLimitMb: number } = { ...DEFAULT_LIMITS, ...options };
  const screen = checkPythonPurity(source);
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
  const functionName = screen.name;

  // Encode every case's arguments here, where a value with no
  // Python equivalent can be answered locally: that case never
  // reaches the shim and lands as could-not-run, while the rest
  // of the batch runs in one process, in order.
  const rows: Array<RunnerRow | null> = cases.map(() => null);
  const batch: Array<{ index: number; testCase: RunnerCase; encodedArgs: PythonEncodedValue }> = [];
  cases.forEach((testCase, index) => {
    try {
      const encodedArgs = encodePythonValue(testCase.args || []);
      batch.push({ index, testCase, encodedArgs });
    } catch (err) {
      if (err instanceof PythonValueError) {
        rows[index] = couldNotRunRow(testCase, functionName, err.message);
      } else {
        throw err;
      }
    }
  });

  if (batch.length > 0) {
    const batchRows = await runBatchInShim(
      source,
      functionName,
      batch,
      limits,
      options.pythonPath ?? "python3",
    );
    batch.forEach(({ index }, position) => {
      rows[index] = batchRows[position];
    });
  }

  const finalRows = rows as RunnerRow[];

  // An assumption counts as held only when every row that ran
  // for it held. Could-not-run rows are excluded from the
  // accounting altogether (see the header): they are listed on
  // the wall with their reason and move no count.
  const byAssumption = new Map<string, boolean>();
  for (const row of finalRows) {
    if (row.outcome === "could-not-run") continue;
    const key = row.caseId ?? row.assumption;
    const previous = byAssumption.get(key);
    byAssumption.set(key, previous === false ? false : row.status === "held");
  }
  const assumptionsHeld = [...byAssumption.values()].filter(Boolean).length;

  return {
    functionName,
    rejected: false,
    rejectionCode: null,
    rejectionReason: null,
    rows: finalRows,
    summary: {
      inputs: finalRows.length,
      assumptionsTested: byAssumption.size,
      assumptionsHeld,
    },
  };
}
