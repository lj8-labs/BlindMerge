// Java harness runner: the execution engine for Java functions,
// in the same shape as the sandbox runner (src/runner/sandbox.ts)
// so results land in the shared FunctionResult shape.
//
//   runJavaCases(source, functionName, cases, options) -> a function result
//   runJavaSingle(source, functionName, args, options) -> one row
//
// How it works: the source under test (a Java compilation unit, or
// a bare method, which is wrapped in a generated class) is written
// to a fresh temporary directory next to a generated harness
// (src/runner/java-harness-source.ts), compiled once with javac,
// and run as a separate JVM process. Cases cross as JSON lines in
// the shared tagged encoding (src/runner/serialize.ts): the harness
// marshals each argument list onto the target method's declared
// parameter types, invokes the method reflectively, and writes
// one outcome line per case. Compilation is cached per source
// text for the life of this process, so a file with ten functions
// is compiled once, never once per function.
//
// The outcome mapping follows the shared runner protocol, with
// one Java-specific outcome the scoping for compiled languages
// requires: a case whose arguments cannot become the declared
// Java types (or whose result cannot cross back) is could-not-run,
// recorded as a row with status "rejected", outcome "could-not-run"
// and a rejectionCode naming the boundary failure. It is never
// counted as held and never as broke: could-not-run rows are
// excluded from the summary's tested and held counts. When the
// Java adapter is assembled (with the discovery and extractor
// cards), the scan layer's per-assumption accounting needs the
// same exclusion; that is recorded here as the integration point.
//
// Limits mirror the sandbox: a per-case hard deadline (the JVM is
// killed and restarted for the remaining cases), and the JVM heap
// capped at the memory limit, an out-of-memory death landing as a
// limit-exceeded row. A source that does not compile, a method
// that is not in the source, or a machine with no JDK rejects the
// whole function with the plain reason, the way the purity screen
// rejects a JavaScript function it cannot test.

import { execFile, spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { argsToJson, decodeValue, formatCall, formatValue } from "./serialize.js";
import { DEFAULT_LIMITS } from "./sandbox.js";
import type { FunctionResult, RunOptions, RunnerCase, RunnerRow } from "./sandbox.js";
import { JAVA_HARNESS_SOURCE } from "./java-harness-source.js";

export interface JavaRunOptions extends RunOptions {
  // A JDK home (the directory holding bin/javac and bin/java).
  // Defaults to BLINDMERGE_JAVA_HOME, then JAVA_HOME, then a PATH
  // search.
  javaHome?: string;
  // Explicit tool paths, overriding javaHome.
  javacPath?: string;
  javaPath?: string;
  // The bound on one javac invocation, in milliseconds.
  compileTimeoutMs?: number;
}

export interface JavaToolchain {
  java: string;
  javac: string;
  home: string | null;
  version: string;
}

const DEFAULT_COMPILE_TIMEOUT_MS = 60000;
// The corpus semantics were locked under Europe/London (the DST
// entry depends on it), and the scan workflow sets the same zone
// for the execute job; the harness process gets it explicitly so
// local runs agree with hosted ones.
const HARNESS_TIMEZONE = "Europe/London";

// ----------------------------------------------------------------
// Toolchain
// ----------------------------------------------------------------

async function isExecutable(file: string): Promise<boolean> {
  try {
    await fs.access(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function javacVersion(javac: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(javac, ["-version"], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        resolve(null);
        return;
      }
      const text = `${stdout}\n${stderr}`.trim();
      resolve(text.length > 0 ? (text.split("\n")[0] ?? null) : null);
    });
  });
}

async function toolchainAt(home: string): Promise<JavaToolchain | null> {
  const javac = path.join(home, "bin", "javac");
  const java = path.join(home, "bin", "java");
  if ((await isExecutable(javac)) && (await isExecutable(java))) {
    const version = await javacVersion(javac);
    if (version !== null) return { java, javac, home, version };
  }
  return null;
}

async function resolveToolchain(options: JavaRunOptions): Promise<JavaToolchain | null> {
  if (options.javacPath && options.javaPath) {
    const version = await javacVersion(options.javacPath);
    if (version !== null && (await isExecutable(options.javaPath))) {
      return { java: options.javaPath, javac: options.javacPath, home: options.javaHome ?? null, version };
    }
    return null;
  }
  const homes: string[] = [];
  if (options.javaHome) homes.push(options.javaHome);
  if (process.env.BLINDMERGE_JAVA_HOME) homes.push(process.env.BLINDMERGE_JAVA_HOME);
  if (process.env.JAVA_HOME) homes.push(process.env.JAVA_HOME);
  for (const home of homes) {
    const found = await toolchainAt(home);
    if (found) return found;
  }
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    const javac = path.join(dir, "javac");
    const java = path.join(dir, "java");
    if ((await isExecutable(javac)) && (await isExecutable(java))) {
      const version = await javacVersion(javac);
      if (version !== null) {
        const home = path.basename(dir) === "bin" ? path.dirname(dir) : null;
        return { java, javac, home, version };
      }
    }
  }
  return null;
}

let defaultToolchain: Promise<JavaToolchain | null> | undefined;

// Find the JDK this machine offers, or null when there is none.
// The default (no explicit paths) lookup is cached for the life
// of the process.
export function findJavaToolchain(options: JavaRunOptions = {}): Promise<JavaToolchain | null> {
  if (options.javacPath || options.javaPath || options.javaHome) {
    return resolveToolchain(options);
  }
  if (!defaultToolchain) defaultToolchain = resolveToolchain(options);
  return defaultToolchain;
}

// ----------------------------------------------------------------
// Source shape
// ----------------------------------------------------------------

interface JavaSourceShape {
  packageName: string | null;
  fileName: string;
  // Fully qualified candidate class names, the public type first,
  // then the rest in declaration order.
  classNames: string[];
  // The compilation unit text to write and compile.
  unit: string;
}

function qualify(packageName: string | null, name: string): string {
  return packageName ? `${packageName}.${name}` : name;
}

// The import declarations a generated bare-method unit
// carries. The execution source this layer receives is
// per-function text (discovery's slices, joined by the scan
// layer's buildExecutionSource): it has no compilation-unit
// context of its own, so the source file's own import
// declarations are not in the text and cannot be carried
// through at this layer. The generated unit therefore gets
// the standard floor an ordinary Java file carries, so a
// method naming Calendar, Date, List or LocalDate compiles
// the way it would in its own file; the card 182 gate
// measured four corpus functions failing to compile through
// the adapter before this floor existed. The whole-file path
// in analyseJavaSource is untouched: a source with its own
// type declarations keeps its own imports exactly as written.
// One literal rather than a joined list, so the scan layer
// can carry the binding into an execution context exactly as
// written (a computed value cannot be included as a literal).
const JAVA_BARE_METHOD_IMPORTS =
  "import java.util.*;\nimport java.time.*;";

// Read the compilation unit's shape from its text: its package,
// its declared types, and the file name javac needs. A source
// with no type declaration is a bare method (or several) and is
// wrapped in a generated class under the standard import
// declarations above. This is a light textual read, not
// a parse: the discovery card owns the real parse tree. A type
// named only inside a comment would be listed as a candidate and
// then simply not found at load time, which costs nothing.
export function analyseJavaSource(source: string): JavaSourceShape {
  const packageMatch = /^\s*package\s+([\w.]+)\s*;/m.exec(source);
  const packageName = packageMatch ? packageMatch[1] ?? null : null;
  const typePattern = /\b(public\s+)?(?:final\s+|abstract\s+|sealed\s+|non-sealed\s+)?(?:class|interface|enum|record)\s+(\w+)/g;
  const types: { name: string; isPublic: boolean }[] = [];
  let match: RegExpExecArray | null;
  while ((match = typePattern.exec(source)) !== null) {
    const name = match[2];
    if (name !== undefined) types.push({ name, isPublic: Boolean(match[1]) });
  }
  if (types.length === 0) {
    const unit = `${packageName ? `package ${packageName};\n` : ""}${JAVA_BARE_METHOD_IMPORTS}\n\npublic class BlindMergeTarget {\n${source}\n}\n`;
    return {
      packageName,
      fileName: "BlindMergeTarget.java",
      classNames: [qualify(packageName, "BlindMergeTarget")],
      unit,
    };
  }
  const ordered = [...types.filter((t) => t.isPublic), ...types.filter((t) => !t.isPublic)];
  const fileBase = (types.find((t) => t.isPublic) ?? types[0])!.name;
  return {
    packageName,
    fileName: `${fileBase}.java`,
    classNames: ordered.map((t) => qualify(packageName, t.name)),
    unit: source,
  };
}

// ----------------------------------------------------------------
// Compilation
// ----------------------------------------------------------------

class JavaCompileError extends Error {}

interface CompiledUnit {
  classesDir: string;
  shape: JavaSourceShape;
}

const compileCache = new Map<string, Promise<CompiledUnit>>();
const tempDirs: string[] = [];
let exitHookInstalled = false;

function noteTempDir(dir: string): void {
  tempDirs.push(dir);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => {
      for (const d of tempDirs) {
        try {
          rmSync(d, { recursive: true, force: true });
        } catch {
          // Best effort only: the directory is in the OS temp area.
        }
      }
    });
  }
}

async function doCompile(
  toolchain: JavaToolchain,
  source: string,
  compileTimeoutMs: number,
): Promise<CompiledUnit> {
  const shape = analyseJavaSource(source);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "blindmerge-java-"));
  noteTempDir(dir);
  const classesDir = path.join(dir, "classes");
  await fs.mkdir(classesDir, { recursive: true });
  const targetFile = path.join(dir, shape.fileName);
  const harnessFile = path.join(dir, "BlindMergeHarness.java");
  await fs.writeFile(targetFile, shape.unit, "utf8");
  const harnessSource = `${shape.packageName ? `package ${shape.packageName};\n` : ""}${JAVA_HARNESS_SOURCE}`;
  await fs.writeFile(harnessFile, harnessSource, "utf8");
  await new Promise<void>((resolve, reject) => {
    execFile(
      toolchain.javac,
      ["-encoding", "UTF-8", "-d", classesDir, targetFile, harnessFile],
      { timeout: compileTimeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        const text = String(stderr ?? "");
        const errorLine = text
          .split("\n")
          .map((line) => line.trim())
          .find((line) => line.includes("error:"));
        const detail = (errorLine ?? text.split("\n").find((line) => line.trim().length > 0) ?? "unknown compiler error")
          .replace(/^.*\.java:\d+:\s*/, "")
          .replace(/^error:\s*/, "");
        reject(new JavaCompileError(`the Java source did not compile: ${detail}`));
      },
    );
  });
  return { classesDir, shape };
}

// Compile a source once per process, however many functions are
// run against it afterwards.
function compileUnit(
  toolchain: JavaToolchain,
  source: string,
  compileTimeoutMs: number,
): Promise<CompiledUnit> {
  const key = createHash("sha256").update(JAVA_HARNESS_SOURCE).update("\0").update(source).digest("hex");
  const cached = compileCache.get(key);
  if (cached) return cached;
  const pending = doCompile(toolchain, source, compileTimeoutMs);
  compileCache.set(key, pending);
  // A failed compile is not cached: a later call may retry, for
  // example after the toolchain changes.
  pending.catch(() => {
    if (compileCache.get(key) === pending) compileCache.delete(key);
  });
  return pending;
}

// ----------------------------------------------------------------
// The harness process
// ----------------------------------------------------------------

type ProtocolMessage =
  | { status: "ready" }
  | { status: "fatal"; code: string; message: string }
  | { status: "returned"; result: unknown }
  | { status: "threw"; errorName: string; errorMessage: string }
  | { status: "could-not-run"; code: string; reason: string };

// Line-at-a-time reading over a stream, with a per-read deadline.
class LineReader {
  private buffer = "";
  private lines: string[] = [];
  private waiters: { resolve: (line: string | null) => void }[] = [];
  private closed = false;

  push(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf("\n");
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(line);
      else this.lines.push(line);
      idx = this.buffer.indexOf("\n");
    }
  }

  close(): void {
    this.closed = true;
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) waiter.resolve(null);
  }

  readLine(timeoutMs: number): Promise<string | null> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const waiter = {
        resolve: (line: string | null) => {
          clearTimeout(timer);
          resolve(line);
        },
      };
      timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

interface HarnessSession {
  child: ChildProcessWithoutNullStreams;
  reader: LineReader;
  stderrTail: () => string;
  exited: () => boolean;
  kill: () => void;
}

function startHarness(
  toolchain: JavaToolchain,
  unit: CompiledUnit,
  functionName: string,
  memoryLimitMb: number,
): HarnessSession {
  const harnessClass = qualify(unit.shape.packageName, "BlindMergeHarness");
  const child = spawn(
    toolchain.java,
    [
      `-Xmx${memoryLimitMb}m`,
      "-cp",
      unit.classesDir,
      harnessClass,
      unit.shape.classNames.join(","),
      functionName,
    ],
    { env: { ...process.env, TZ: HARNESS_TIMEZONE } },
  );
  const reader = new LineReader();
  let stderr = "";
  let hasExited = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => reader.push(chunk));
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  child.stdin.on("error", () => {
    // A write to a dead process surfaces through the read side;
    // this handler only keeps the stream error from going
    // unhandled.
  });
  child.once("error", () => {
    hasExited = true;
    reader.close();
  });
  child.once("exit", () => {
    hasExited = true;
    reader.close();
  });
  return {
    child,
    reader,
    stderrTail: () => stderr.trim(),
    exited: () => hasExited,
    kill: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    },
  };
}

// Read lines until one is a protocol message, skipping anything
// else the process printed (a function under test can print to
// stdout; its output is not protocol). Returns null when the
// deadline passes or the process ends first.
async function readProtocolLine(
  session: HarnessSession,
  timeoutMs: number,
): Promise<ProtocolMessage | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const line = await session.reader.readLine(remaining);
    if (line === null) return null;
    try {
      const parsed: unknown = JSON.parse(line);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        typeof (parsed as { status?: unknown }).status === "string"
      ) {
        return parsed as ProtocolMessage;
      }
    } catch {
      // Not protocol: keep waiting inside the same deadline.
    }
  }
}

// ----------------------------------------------------------------
// Rows
// ----------------------------------------------------------------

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

function rejectedResult(
  functionName: string,
  code: string,
  reason: string,
): FunctionResult {
  return {
    functionName,
    rejected: true,
    rejectionCode: code,
    rejectionReason: reason,
    rows: [],
    summary: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0 },
  };
}

function rowFromMessage(
  testCase: RunnerCase,
  functionName: string,
  message: ProtocolMessage,
): RunnerRow {
  const base = {
    caseId: testCase.id ?? null,
    assumption: testCase.assumption ?? "",
    input: formatCall(functionName, testCase.args || []),
  };
  if (message.status === "returned") {
    const value = decodeValue(message.result);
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
  if (message.status === "threw") {
    return {
      ...base,
      status: "broke",
      outcome: "threw",
      output: `threw ${message.errorName}: ${message.errorMessage}`,
    };
  }
  if (message.status === "could-not-run") {
    return {
      ...base,
      status: "rejected",
      outcome: "could-not-run",
      output: message.reason,
      rejectionCode: message.code,
    };
  }
  // A fatal or ready line where a case outcome belongs means the
  // harness itself misbehaved; record it as an errored row rather
  // than guessing at the function's behaviour.
  return {
    ...base,
    status: "broke",
    outcome: "errored",
    output: "stopped: the Java harness sent an unexpected message",
  };
}

// ----------------------------------------------------------------
// The runner
// ----------------------------------------------------------------

// Run a whole set of cases against one Java method, in the order
// given. Never throws for a misbehaving function or an unusable
// source: every failure mode lands in the returned result. Throws
// only for a malformed request (no function name, cases not a
// list), a caller bug.
export async function runJavaCases(
  source: string,
  functionName: string,
  cases: RunnerCase[],
  options: JavaRunOptions = {},
): Promise<FunctionResult> {
  if (!Array.isArray(cases)) throw new TypeError("cases must be a list");
  if (!functionName) throw new TypeError("a function name is required");
  const limits: { timeoutMs: number; memoryLimitMb: number } = { ...DEFAULT_LIMITS, ...options };
  if (cases.length === 0) {
    return {
      functionName,
      rejected: false,
      rejectionCode: null,
      rejectionReason: null,
      rows: [],
      summary: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0 },
    };
  }

  const toolchain = await findJavaToolchain(options);
  if (!toolchain) {
    return rejectedResult(
      functionName,
      "no-java-toolchain",
      "no Java toolchain (a JDK with javac and java) was found, so the function could not be run",
    );
  }

  let unit: CompiledUnit;
  try {
    unit = await compileUnit(toolchain, source, options.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS);
  } catch (err) {
    if (err instanceof JavaCompileError) {
      return rejectedResult(functionName, "compile-failed", err.message);
    }
    throw err;
  }

  const rows: RunnerRow[] = [];
  let live: HarnessSession | null = null;

  // Start (or restart) the harness process and complete its
  // handshake. A fatal handshake answer rejects the whole
  // function: there is no method to run cases against.
  const ensureSession = async (): Promise<
    { fatal: { code: string; message: string }; session: null } | { fatal: null; session: HarnessSession }
  > => {
    const started = startHarness(toolchain, unit, functionName, limits.memoryLimitMb);
    const handshakeMs = Math.max(limits.timeoutMs + 250, 10000);
    const first = await readProtocolLine(started, handshakeMs);
    if (first && first.status === "ready") return { fatal: null, session: started };
    const tail = started.stderrTail();
    started.kill();
    if (first && first.status === "fatal") {
      return { fatal: { code: first.code, message: first.message }, session: null };
    }
    return {
      fatal: {
        code: "harness-failed",
        message: tail
          ? `the Java harness stopped before it could run: ${tail.split("\n").pop() ?? tail}`
          : "the Java harness stopped before it could run",
      },
      session: null,
    };
  };

  for (const testCase of cases) {
    if (!live) {
      const started = await ensureSession();
      if (started.fatal) {
        return rejectedResult(functionName, started.fatal.code, started.fatal.message);
      }
      live = started.session;
    }
    const active = live;
    const base = {
      caseId: testCase.id ?? null,
      assumption: testCase.assumption ?? "",
      input: formatCall(functionName, testCase.args || []),
    };
    try {
      active.child.stdin.write(`${argsToJson(testCase.args || [])}\n`);
    } catch {
      // The process died between cases; the read below lands the
      // row through the exit path.
    }
    const message = await readProtocolLine(active, limits.timeoutMs + 250);
    if (message !== null) {
      rows.push(rowFromMessage(testCase, functionName, message));
      continue;
    }
    // No outcome line: the deadline passed, or the process ended
    // mid-case. Either way this session is finished.
    const wasRunning = !active.exited();
    const tail = active.stderrTail();
    active.kill();
    live = null;
    if (wasRunning) {
      rows.push({ ...base, status: "broke", outcome: "timed-out", output: "timed out: stopped at the time limit" });
    } else if (/OutOfMemoryError|heap space|GC overhead/i.test(tail)) {
      rows.push({ ...base, status: "broke", outcome: "limit-exceeded", output: "stopped: it passed the memory limit" });
    } else {
      rows.push({
        ...base,
        status: "broke",
        outcome: "errored",
        output: tail ? `stopped: ${tail.split("\n").pop() ?? tail}` : "stopped: the Java process ended without an outcome",
      });
    }
  }
  if (live) {
    live.kill();
    live = null;
  }

  // An assumption counts as held only when every row testing it
  // held. Could-not-run rows are excluded from the counts: they
  // tested nothing about the function.
  const byAssumption = new Map<string, boolean>();
  for (const row of rows) {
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
    rows,
    summary: {
      inputs: rows.length,
      assumptionsTested: byAssumption.size,
      assumptionsHeld,
    },
  };
}

// Run one call. Mirrors runJavaCases' contract for a single
// argument list.
export async function runJavaSingle(
  source: string,
  functionName: string,
  args: unknown[],
  options: JavaRunOptions = {},
): Promise<RunnerRow> {
  if (!Array.isArray(args)) throw new TypeError("args must be a list of arguments");
  const result = await runJavaCases(source, functionName, [{ args }], options);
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
  return result.rows[0]!;
}
