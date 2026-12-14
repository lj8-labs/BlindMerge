// C# harness runner: the execution engine for C# functions, in
// the same shape as the sandbox runner (src/runner/sandbox.ts)
// so results land in the shared FunctionResult shape. It is the
// Java harness runner (src/runner/java.ts) carried across to
// C#, following the Java harness pattern as card 180 specifies.
//
//   runCSharpCases(source, functionName, cases, options) -> a function result
//   runCSharpSingle(source, functionName, args, options) -> one row
//
// How it works: the source under test (a C# compilation unit, or
// a bare method, which is wrapped in a generated class) is
// written to a fresh temporary directory next to a generated
// harness (src/runner/csharp-harness-source.ts) inside a
// generated project, built once with the .NET SDK, and run as a
// separate process. Cases cross as JSON lines in the shared
// tagged encoding (src/runner/serialize.ts): the harness
// marshals each argument list onto the target method's declared
// parameter types, invokes the method reflectively, and writes
// one outcome line per case. Compilation is cached per source
// text for the life of this process, so a file with ten methods
// is compiled once, never once per method.
//
// The outcome mapping follows the shared runner protocol, with
// the same compiled-language outcome the Java harness records: a
// case whose arguments cannot become the declared C# types (or
// whose result cannot cross back) is could-not-run, recorded as
// a row with status "rejected", outcome "could-not-run" and a
// rejectionCode naming the boundary failure. It is never counted
// as held and never as broke: could-not-run rows are excluded
// from the summary's tested and held counts. When the C#
// adapter is assembled (the registration card), the scan layer's
// per-assumption accounting needs the same exclusion; that is
// recorded here as the integration point.
//
// Limits mirror the sandbox: a per-case hard deadline (the
// process is killed and restarted for the remaining cases), and
// the runtime heap capped at the memory limit through the
// GC heap hard limit, an out-of-memory death landing as a
// limit-exceeded row. A source that does not compile, a method
// that is not in the source, or a machine with no .NET SDK
// rejects the whole function with the plain reason, the way the
// purity screen rejects a function it cannot test.

import { execFile, spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, promises as fs, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { argsToJson, decodeValue, formatCall, formatValue } from "./serialize.js";
import { DEFAULT_LIMITS } from "./sandbox.js";
import type { FunctionResult, RunOptions, RunnerCase, RunnerRow } from "./sandbox.js";
import { CSHARP_HARNESS_SOURCE } from "./csharp-harness-source.js";

export interface CSharpRunOptions extends RunOptions {
  // A .NET install home (the directory holding the dotnet
  // executable, in the portable layout the corpus verification
  // recorded). Defaults to BLINDMERGE_DOTNET_HOME, then
  // DOTNET_ROOT, then the machine's recorded portable install,
  // then a PATH search.
  dotnetHome?: string;
  // An explicit dotnet executable path, overriding dotnetHome.
  dotnetPath?: string;
  // The bound on one dotnet build invocation, in milliseconds.
  compileTimeoutMs?: number;
}

export interface CSharpToolchain {
  dotnet: string;
  home: string | null;
  version: string;
}

// A cold SDK build (restore plus compile) is slower than a
// javac invocation, so the default bound is wider than the Java
// runner's; it is a bound on the build step only, never on a
// case.
const DEFAULT_COMPILE_TIMEOUT_MS = 120000;
// The corpus semantics were locked under Europe/London (the DST
// entry depends on it), and the scan workflow sets the same zone
// for the execute job; the harness process gets it explicitly so
// local runs agree with hosted ones.
const HARNESS_TIMEZONE = "Europe/London";
// Where this machine's portable .NET SDK 8 lives, as recorded
// when the C# benchmark corpus was locked (its LOCK.md): the
// official SDK tarball extracted under the home cache, with no
// system-wide install. It is one candidate home among several,
// checked for existence like every other candidate, and costs
// nothing on a machine where it is absent.
const LOCAL_PORTABLE_DOTNET_HOME = path.join(os.homedir(), ".cache", "dotnet-csharp-corpus");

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

function dotnetVersion(dotnet: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      dotnet,
      ["--version"],
      { timeout: 15000, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" } },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const text = String(stdout ?? "").trim();
        resolve(text.length > 0 ? (text.split("\n")[0] ?? null) : null);
      },
    );
  });
}

async function toolchainAt(home: string): Promise<CSharpToolchain | null> {
  const dotnet = path.join(home, "dotnet");
  if (await isExecutable(dotnet)) {
    const version = await dotnetVersion(dotnet);
    if (version !== null) return { dotnet, home, version };
  }
  return null;
}

async function resolveToolchain(options: CSharpRunOptions): Promise<CSharpToolchain | null> {
  if (options.dotnetPath) {
    const version = await dotnetVersion(options.dotnetPath);
    if (version !== null && (await isExecutable(options.dotnetPath))) {
      return { dotnet: options.dotnetPath, home: options.dotnetHome ?? null, version };
    }
    return null;
  }
  const homes: string[] = [];
  if (options.dotnetHome) homes.push(options.dotnetHome);
  if (process.env.BLINDMERGE_DOTNET_HOME) homes.push(process.env.BLINDMERGE_DOTNET_HOME);
  if (process.env.DOTNET_ROOT) homes.push(process.env.DOTNET_ROOT);
  homes.push(LOCAL_PORTABLE_DOTNET_HOME);
  for (const home of homes) {
    const found = await toolchainAt(home);
    if (found) return found;
  }
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    const dotnet = path.join(dir, "dotnet");
    if (await isExecutable(dotnet)) {
      const version = await dotnetVersion(dotnet);
      if (version !== null) return { dotnet, home: dir, version };
    }
  }
  return null;
}

let defaultToolchain: Promise<CSharpToolchain | null> | undefined;

// Find the .NET SDK this machine offers, or null when there is
// none. The default (no explicit paths) lookup is cached for
// the life of the process.
export function findCSharpToolchain(options: CSharpRunOptions = {}): Promise<CSharpToolchain | null> {
  if (options.dotnetPath || options.dotnetHome) {
    return resolveToolchain(options);
  }
  if (!defaultToolchain) defaultToolchain = resolveToolchain(options);
  return defaultToolchain;
}

// The DOTNET_ROOT a child process needs, when the toolchain's
// home really is an install root (it holds an sdk directory).
// A PATH hit in a shared bin directory is not an install root
// and is left alone.
function dotnetRootEnv(toolchain: CSharpToolchain): Record<string, string> {
  if (toolchain.home && existsSync(path.join(toolchain.home, "sdk"))) {
    return { DOTNET_ROOT: toolchain.home };
  }
  return {};
}

function childEnv(toolchain: CSharpToolchain): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_NOLOGO: "1",
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
    ...dotnetRootEnv(toolchain),
  };
}

// ----------------------------------------------------------------
// Source shape
// ----------------------------------------------------------------

interface CSharpSourceShape {
  namespaceName: string | null;
  fileName: string;
  // Candidate class names (simple names), the public types
  // first, then the rest in declaration order.
  classNames: string[];
  // The compilation unit text to write and compile.
  unit: string;
}

// The using directives a generated bare-method unit carries.
// The execution source this layer receives is per-function text
// (discovery's slices, joined by the scan layer's
// buildExecutionSource): it has no compilation-unit context of
// its own, so the source file's own using directives are not in
// the text and cannot be carried through at this layer. The
// generated unit therefore gets the standard floor an ordinary
// C# file carries, so a method naming Math, DateTime, List<T>
// or LINQ compiles the way it would in its own file; the card
// 183 gate measured nine corpus functions failing to compile
// through the scan path before this floor existed. The
// whole-file path in analyseCSharpSource is untouched: a source
// with its own type declarations keeps its own usings exactly
// as written.
// One literal rather than a joined list, so the scan layer can
// carry the binding into an execution context exactly as
// written (a computed value cannot be included as a literal).
const CSHARP_BARE_METHOD_USINGS =
  "using System;\nusing System.Collections.Generic;\nusing System.Globalization;\nusing System.Linq;";

// Read the compilation unit's shape from its text: its
// namespace, its declared types, and the file name the target
// file carries in the generated project. A source with no type
// declaration is a bare method (or several) and is wrapped in a
// generated class under the standard using directives above.
// This is a light textual read, not a parse: the discovery card
// owns the real parse tree. A type named only inside a comment
// would be listed as a candidate and then simply not preferred
// at search time, which costs nothing (the harness searches
// every type in the assembly regardless).
export function analyseCSharpSource(source: string): CSharpSourceShape {
  const namespaceMatch = /^\s*namespace\s+([\w.]+)\s*[;{]/m.exec(source);
  const namespaceName = namespaceMatch ? namespaceMatch[1] ?? null : null;
  const typePattern =
    /\b(public\s+)?(?:sealed\s+|abstract\s+|static\s+|partial\s+|readonly\s+|ref\s+)?(?:class|struct|record(?:\s+(?:class|struct))?|interface|enum)\s+(\w+)/g;
  const types: { name: string; isPublic: boolean }[] = [];
  let match: RegExpExecArray | null;
  while ((match = typePattern.exec(source)) !== null) {
    const name = match[2];
    if (name !== undefined) types.push({ name, isPublic: Boolean(match[1]) });
  }
  if (types.length === 0) {
    const unit = `${CSHARP_BARE_METHOD_USINGS}\n\npublic class BlindMergeTarget {\n${source}\n}\n`;
    return {
      namespaceName,
      fileName: "BlindMergeTarget.cs",
      classNames: ["BlindMergeTarget"],
      unit,
    };
  }
  const ordered = [...types.filter((t) => t.isPublic), ...types.filter((t) => !t.isPublic)];
  const fileBase = (types.find((t) => t.isPublic) ?? types[0])!.name;
  return {
    namespaceName,
    fileName: `${fileBase}.cs`,
    classNames: ordered.map((t) => t.name),
    unit: source,
  };
}

// ----------------------------------------------------------------
// Compilation
// ----------------------------------------------------------------

class CSharpCompileError extends Error {}

interface CompiledUnit {
  assemblyPath: string;
  shape: CSharpSourceShape;
}

function projectText(shape: CSharpSourceShape): string {
  return [
    '<Project Sdk="Microsoft.NET.Sdk">',
    "  <PropertyGroup>",
    "    <OutputType>Exe</OutputType>",
    "    <TargetFramework>net8.0</TargetFramework>",
    "    <ImplicitUsings>disable</ImplicitUsings>",
    "    <Nullable>disable</Nullable>",
    "    <AssemblyName>BlindMergeRun</AssemblyName>",
    "    <StartupObject>BlindMergeHarness</StartupObject>",
    "    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>",
    "  </PropertyGroup>",
    "  <ItemGroup>",
    `    <Compile Include="${shape.fileName}" />`,
    '    <Compile Include="BlindMergeHarness.cs" />',
    "  </ItemGroup>",
    "</Project>",
    "",
  ].join("\n");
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
  toolchain: CSharpToolchain,
  source: string,
  compileTimeoutMs: number,
): Promise<CompiledUnit> {
  const shape = analyseCSharpSource(source);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "blindmerge-csharp-"));
  noteTempDir(dir);
  const outDir = path.join(dir, "out");
  const targetFile = path.join(dir, shape.fileName);
  const harnessFile = path.join(dir, "BlindMergeHarness.cs");
  const projectFile = path.join(dir, "BlindMergeRun.csproj");
  await fs.writeFile(targetFile, shape.unit, "utf8");
  await fs.writeFile(harnessFile, CSHARP_HARNESS_SOURCE, "utf8");
  await fs.writeFile(projectFile, projectText(shape), "utf8");
  await new Promise<void>((resolve, reject) => {
    execFile(
      toolchain.dotnet,
      ["build", projectFile, "-c", "Release", "-o", outDir, "--nologo"],
      { timeout: compileTimeoutMs, maxBuffer: 8 * 1024 * 1024, env: childEnv(toolchain) },
      (err, stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        const text = `${stdout ?? ""}\n${stderr ?? ""}`;
        const errorLine = text
          .split("\n")
          .map((line) => line.trim())
          .find((line) => /error CS\d+/.test(line));
        let detail = "unknown compiler error";
        if (errorLine !== undefined) {
          const detailMatch = /error CS\d+:\s*(.+)/.exec(errorLine);
          detail = (detailMatch?.[1] ?? errorLine).replace(/\s*\[.*\]\s*$/, "");
        } else {
          const firstLine = text.split("\n").find((line) => line.trim().length > 0);
          if (firstLine !== undefined) detail = firstLine.trim();
        }
        reject(new CSharpCompileError(`the C# source did not compile: ${detail}`));
      },
    );
  });
  return { assemblyPath: path.join(outDir, "BlindMergeRun.dll"), shape };
}

// Compile a source once per process, however many methods are
// run against it afterwards.
function compileUnit(
  toolchain: CSharpToolchain,
  source: string,
  compileTimeoutMs: number,
): Promise<CompiledUnit> {
  const key = createHash("sha256").update(CSHARP_HARNESS_SOURCE).update("\0").update(source).digest("hex");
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
  toolchain: CSharpToolchain,
  unit: CompiledUnit,
  functionName: string,
  memoryLimitMb: number,
): HarnessSession {
  const child = spawn(
    toolchain.dotnet,
    [unit.assemblyPath, unit.shape.classNames.join(","), functionName],
    {
      env: {
        ...childEnv(toolchain),
        TZ: HARNESS_TIMEZONE,
        // The sandbox's memory limit, carried to the runtime as
        // its GC heap hard limit (a hexadecimal byte count).
        DOTNET_GCHeapHardLimit: (memoryLimitMb * 1024 * 1024).toString(16),
      },
    },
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
// else the process printed (a method under test can print to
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
  // than guessing at the method's behaviour.
  return {
    ...base,
    status: "broke",
    outcome: "errored",
    output: "stopped: the C# harness sent an unexpected message",
  };
}

// ----------------------------------------------------------------
// The runner
// ----------------------------------------------------------------

// Run a whole set of cases against one C# method, in the order
// given. Never throws for a misbehaving method or an unusable
// source: every failure mode lands in the returned result. Throws
// only for a malformed request (no method name, cases not a
// list), a caller bug.
export async function runCSharpCases(
  source: string,
  functionName: string,
  cases: RunnerCase[],
  options: CSharpRunOptions = {},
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

  const toolchain = await findCSharpToolchain(options);
  if (!toolchain) {
    return rejectedResult(
      functionName,
      "no-dotnet-toolchain",
      "no .NET toolchain (the dotnet SDK) was found, so the function could not be run",
    );
  }

  let unit: CompiledUnit;
  try {
    unit = await compileUnit(toolchain, source, options.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS);
  } catch (err) {
    if (err instanceof CSharpCompileError) {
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
          ? `the C# harness stopped before it could run: ${tail.split("\n").pop() ?? tail}`
          : "the C# harness stopped before it could run",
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
    } else if (/OutOfMemory|GC heap|heap limit/i.test(tail)) {
      rows.push({ ...base, status: "broke", outcome: "limit-exceeded", output: "stopped: it passed the memory limit" });
    } else {
      rows.push({
        ...base,
        status: "broke",
        outcome: "errored",
        output: tail ? `stopped: ${tail.split("\n").pop() ?? tail}` : "stopped: the C# process ended without an outcome",
      });
    }
  }
  if (live) {
    live.kill();
    live = null;
  }

  // An assumption counts as held only when every row testing it
  // held. Could-not-run rows are excluded from the counts: they
  // tested nothing about the method.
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

// Run one call. Mirrors runCSharpCases' contract for a single
// argument list.
export async function runCSharpSingle(
  source: string,
  functionName: string,
  args: unknown[],
  options: CSharpRunOptions = {},
): Promise<RunnerRow> {
  if (!Array.isArray(args)) throw new TypeError("args must be a list of arguments");
  const result = await runCSharpCases(source, functionName, [{ args }], options);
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
