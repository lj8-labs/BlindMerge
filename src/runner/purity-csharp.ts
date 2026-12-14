// The deterministic purity screen for C#: the C# half of
// src/runner/purity.js, with the same contract and the same rule
// codes where the concept matches, built the way the Python and
// Java screens are built (src/runner/purity-python.js,
// src/runner/purity-java.js): fixed rules over the parse tree
// (src/parser/csharp.js), same answer for the same source.
// Methods that use randomness, the clock, timers, the network,
// files, the environment, code loading, process launching,
// output writing or input reading, or that reach past their own
// values, are turned away with a plain-language reason and are
// never executed.
//
// The screen's unit is one method declaration's source, the
// slice discovery cuts from a file, parsed inside a synthetic
// class body because a method has no parse outside one (see
// src/parser/csharp.js). The bluntness is the same as the other
// screens': the screen errs towards rejection, tests the whole
// method subtree including nested type bodies, and does not
// resolve what a name is bound to, so a pure method can be turned
// away for a local class or variable that shares a covered type's
// name (a local type called File whose member is reached reads
// as the framework's File). What a name is bound to is
// discovery's question, not the screen's; the screen only judges
// the method's own text. Three allowances are recorded so they
// are not mistaken for oversights: Math members are pure (the
// framework's Math has no impure member), building a path value
// (new FileInfo(...), Path.Combine(...)) touches no file, the
// mirror of the Java screen's path allowance; reading or writing
// through the framework's File and Directory classes is what the
// filesystem rule covers. Async methods are turned away under
// the Python screen's async rule (a Task result cannot be judged
// synchronously by the runner), and iterator methods under its
// generator rule, wherever a yield appears in the subtree
// (calling one hands back a sequence without running the body,
// so a row for one would report a call as tested when nothing
// ran). Java has neither shape.

import type Parser from "tree-sitter";
import { parseCSharpMethod, walkCSharp } from "../parser/csharp.js";
import type { PurityResult, SourceAnalysis, SourceKind } from "./purity.js";

// One parameter a parameter_list binds: its name, and whether it
// is passed by reference in the caller-visible way (ref or out),
// which discovery needs because rebinding such a parameter is
// visible to the caller where rebinding a plain parameter is
// not. Shared in shape with discovery's reader of the same node.
export interface CSharpParameter {
  name: string;
  byRef: boolean;
}

export function parametersCSharp(parameters: Parser.SyntaxNode | null): CSharpParameter[] {
  const result: CSharpParameter[] = [];
  if (parameters === null) return result;
  for (const child of parameters.namedChildren) {
    if (child.type !== "parameter") continue;
    const name = child.childForFieldName("name");
    if (name === null) continue;
    const modifiers = new Set<string>();
    for (const inner of child.namedChildren) {
      if (inner.type === "modifier") modifiers.add(inner.text);
    }
    result.push({ name: name.text, byRef: modifiers.has("ref") || modifiers.has("out") });
  }
  return result;
}

// The parameter names a parameter_list node binds, in order.
export function parameterNamesCSharp(parameters: Parser.SyntaxNode | null): string[] {
  return parametersCSharp(parameters).map((parameter) => parameter.name);
}

// The modifier keywords a declaration carries (public, static,
// readonly, and so on), read from its modifier children. Shared
// with discovery, which reads the same children.
export function modifierKeywordsCSharp(node: Parser.SyntaxNode): Set<string> {
  const keywords = new Set<string>();
  for (const child of node.namedChildren) {
    if (child.type === "modifier") keywords.add(child.text);
  }
  return keywords;
}

// The method node a source's shape was read from, beside the
// shape itself. Null when the shape failed.
interface CSharpShape {
  shape: SourceAnalysis;
  fn: Parser.SyntaxNode | null;
}

function analyseCSharpInternal(source: string): CSharpShape {
  if (typeof source !== "string" || source.trim() === "") {
    return {
      shape: { ok: false, code: "empty-source", reason: "No function was supplied." },
      fn: null,
    };
  }
  const unsupported: CSharpShape = {
    shape: {
      ok: false,
      code: "unsupported-shape",
      reason: "BlindMerge could not lift this function out to test it on its own yet.",
    },
    fn: null,
  };
  const tree = parseCSharpMethod(source);
  let method: Parser.SyntaxNode | null = null;
  walkCSharp(tree.rootNode, (current) => {
    if (method === null && current.type === "method_declaration") {
      method = current;
    }
  });
  if (method === null) return unsupported;
  const found: Parser.SyntaxNode = method;
  const name = found.childForFieldName("name");
  if (name === null) return unsupported;
  // A method with no body (abstract or interface) has nothing to
  // run: the same unsupported-shape answer as a source that holds
  // no method at all.
  if (found.childForFieldName("body") === null) return unsupported;
  return { shape: { ok: true, name: name.text, kind: "declaration" }, fn: found };
}

// Reads the shape of a single C# method source: a method
// declaration (kind "declaration"). Anything else, including a
// constructor, a local function and a method with no body, is an
// explicit unsupported-shape refusal, the same answer the other
// screens give for a shape they cannot lift out.
export function analyseCSharpSource(source: string): SourceAnalysis {
  return analyseCSharpInternal(source).shape;
}

// ---------------------------------------------------------------------------
// Construct collection: one walk over the method's subtree.
// ---------------------------------------------------------------------------

// The member chain a member access is built from, rooted at a
// plain name or at this/base: DateTime.Now is ["DateTime",
// "Now"], System.Console.WriteLine's reach is ["System",
// "Console", "WriteLine"], this.items is ["this", "items"]. A
// reach rooted at a call, a creation or any other expression has
// no plain root and is not recorded.
function memberAccessChain(node: Parser.SyntaxNode): string[] | null {
  const parts: string[] = [];
  let current: Parser.SyntaxNode = node;
  while (current.type === "member_access_expression") {
    const name = current.childForFieldName("name");
    const expression = current.childForFieldName("expression");
    if (name === null || expression === null) return null;
    parts.unshift(name.text);
    current = expression;
  }
  if (current.type === "identifier") return [current.text, ...parts];
  if (current.type === "this") return ["this", ...parts];
  if (current.type === "base") return ["base", ...parts];
  return null;
}

// The type names a chain could be reaching: every capitalised
// segment except, for a member read, the final segment, which is
// the member itself (DateTime.Now reaches the type DateTime;
// System.IO.File reaches File). C# member names are capitalised
// like type names, so unlike the Java screen this cannot pick
// the type out by case alone; naming every capitalised segment
// before the member is the blunt reading, and the header records
// that the screen errs towards rejection.
function typeCandidates(chain: string[], memberIsLast: boolean): Set<string> {
  const segments = memberIsLast ? chain.slice(0, -1) : chain;
  const names = new Set<string>();
  for (const segment of segments) {
    if (/^[A-Z]/.test(segment)) names.add(segment);
  }
  return names;
}

interface Invocation {
  // The object's member chain (["Console"] for
  // Console.WriteLine, ["Random", "Shared"] for
  // Random.Shared.Next), ["this"] for a call on this, [] for a
  // call with no object (a method of the same class), and null
  // when the object is an expression with no plain root.
  chain: string[] | null;
  name: string;
  node: Parser.SyntaxNode;
}

interface ScreenFacts {
  hasYield: boolean;
  chains: string[][];
  invocations: Invocation[];
  creations: string[];
}

function invocationOf(node: Parser.SyntaxNode): Invocation | null {
  const fn = node.childForFieldName("function");
  if (fn === null) return null;
  if (fn.type === "member_access_expression") {
    const chain = memberAccessChain(fn);
    if (chain === null) return null;
    return { chain: chain.slice(0, -1), name: chain[chain.length - 1], node };
  }
  if (fn.type === "member_binding_expression") {
    // A null-conditional call (list?.Add): the receiver is the
    // expression the conditional access hangs off, which has no
    // plain chain here; the call's name still reads.
    const name = fn.childForFieldName("name");
    if (name === null) return null;
    return { chain: null, name: name.text, node };
  }
  if (fn.type === "identifier") return { chain: [], name: fn.text, node };
  if (fn.type === "generic_name") {
    const name = fn.namedChildren[0];
    if (name === undefined) return null;
    return { chain: [], name: name.text, node };
  }
  return null;
}

// The simple name of a created type: the last dotted segment of
// the type as written, with any type arguments cut away
// (System.Collections.Generic.List<int> reads as List).
function createdTypeName(node: Parser.SyntaxNode): string | null {
  const type = node.childForFieldName("type");
  if (type === null) return null;
  const text = type.text.split("<")[0].trim();
  const segments = text.split(".");
  const last = segments[segments.length - 1];
  return last === "" ? null : last;
}

function collectFacts(fn: Parser.SyntaxNode): ScreenFacts {
  const facts: ScreenFacts = { hasYield: false, chains: [], invocations: [], creations: [] };
  walkCSharp(fn, (node) => {
    if (node.type === "yield_statement") facts.hasYield = true;
    if (node.type === "member_access_expression") {
      // Every member access of a reach is recorded, so a reach
      // like DateTime.Now.ToString() records the DateTime.Now
      // prefix as well as the whole chain. An access that is the
      // function of an invocation is recorded through that
      // invocation instead.
      const parent = node.parent;
      if (
        parent !== null &&
        parent.type === "invocation_expression" &&
        parent.childForFieldName("function") === node
      ) {
        return;
      }
      const chain = memberAccessChain(node);
      if (chain !== null) facts.chains.push(chain);
    }
    if (node.type === "invocation_expression") {
      const invocation = invocationOf(node);
      if (invocation !== null) facts.invocations.push(invocation);
    }
    if (node.type === "object_creation_expression") {
      const typeName = createdTypeName(node);
      if (typeName !== null) facts.creations.push(typeName);
    }
  });
  return facts;
}

// ---------------------------------------------------------------------------
// Rules, in the order they are judged, mirroring the Java
// screen's order. The first hit is the answer, as in the other
// screens.
// ---------------------------------------------------------------------------

const NETWORK_TYPES = new Set([
  "Socket",
  "TcpClient",
  "UdpClient",
  "HttpClient",
  "WebClient",
  "HttpWebRequest",
  "WebRequest",
  "Dns",
  "NetworkStream",
]);
const FILESYSTEM_CREATIONS = new Set([
  "FileStream",
  "StreamReader",
  "StreamWriter",
  "BinaryReader",
  "BinaryWriter",
]);

function refusal(code: string, reason: string): PurityResult {
  return { ok: false, code, reason };
}

// Returns { ok: true, name, kind } or { ok: false, code, reason }:
// the same answer shape as checkPurity, checkPythonPurity and
// checkJavaPurity.
export function checkCSharpPurity(source: string): PurityResult {
  const { shape, fn } = analyseCSharpInternal(source);
  if (!shape.ok) return shape;
  if (fn === null) return shape;
  if (modifierKeywordsCSharp(fn).has("async")) {
    return refusal(
      "async-function",
      "It runs asynchronously, so its result cannot be tested on inputs alone yet.",
    );
  }
  const facts = collectFacts(fn);
  if (facts.hasYield) {
    return refusal(
      "generator-function",
      "It is a generator, which hands back a list of values over time instead of returning one result, so it cannot be tested on inputs alone yet.",
    );
  }
  const someInvocation = (test: (invocation: Invocation) => boolean): boolean =>
    facts.invocations.some(test);
  const reaches = (invocation: Invocation, type: string): boolean =>
    invocation.chain !== null && typeCandidates(invocation.chain, false).has(type);
  const chainReaches = (chain: string[], type: string): boolean =>
    typeCandidates(chain, true).has(type);

  if (
    someInvocation(
      (inv) =>
        reaches(inv, "Random") ||
        reaches(inv, "RandomNumberGenerator") ||
        (reaches(inv, "Guid") && inv.name === "NewGuid"),
    ) ||
    facts.chains.some((chain) => chainReaches(chain, "Random")) ||
    facts.creations.some((type) => type === "Random")
  ) {
    return refusal("uses-randomness", "It uses randomness, so its result would change between runs.");
  }
  if (
    facts.chains.some(
      (chain) =>
        (chain[chain.length - 1] === "Now" ||
          chain[chain.length - 1] === "UtcNow" ||
          chain[chain.length - 1] === "Today") &&
        (chainReaches(chain, "DateTime") || chainReaches(chain, "DateTimeOffset")),
    ) ||
    facts.chains.some(
      (chain) =>
        (chain[chain.length - 1] === "TickCount" || chain[chain.length - 1] === "TickCount64") &&
        chainReaches(chain, "Environment"),
    ) ||
    someInvocation(
      (inv) =>
        inv.chain !== null &&
        (inv.chain[inv.chain.length - 1] === "Now" ||
          inv.chain[inv.chain.length - 1] === "UtcNow" ||
          inv.chain[inv.chain.length - 1] === "Today") &&
        (typeCandidates(inv.chain, true).has("DateTime") ||
          typeCandidates(inv.chain, true).has("DateTimeOffset")),
    ) ||
    someInvocation((inv) => reaches(inv, "Stopwatch")) ||
    facts.creations.some((type) => type === "Stopwatch")
  ) {
    return refusal("reads-the-clock", "It reads the current time, so its result would change between runs.");
  }
  if (
    someInvocation(
      (inv) =>
        (inv.name === "Sleep" && reaches(inv, "Thread")) ||
        (inv.name === "Delay" && reaches(inv, "Task")),
    ) ||
    facts.creations.some((type) => type === "Timer")
  ) {
    return refusal(
      "uses-timers",
      "It waits while it runs, which is a side effect BlindMerge cannot test on inputs alone.",
    );
  }
  if (
    facts.chains.some((chain) => {
      const candidates = typeCandidates(chain, true);
      for (const type of NETWORK_TYPES) if (candidates.has(type)) return true;
      return false;
    }) ||
    someInvocation((inv) => {
      if (inv.chain === null) return false;
      const candidates = typeCandidates(inv.chain, false);
      for (const type of NETWORK_TYPES) if (candidates.has(type)) return true;
      return false;
    }) ||
    facts.creations.some((type) => NETWORK_TYPES.has(type))
  ) {
    return refusal("uses-network", "It reads or writes the network, so it cannot be tested on inputs alone.");
  }
  if (
    someInvocation(
      (inv) =>
        reaches(inv, "Environment") &&
        (inv.name === "GetEnvironmentVariable" || inv.name === "GetEnvironmentVariables"),
    ) ||
    facts.chains.some(
      (chain) =>
        chainReaches(chain, "Environment") &&
        (chain[chain.length - 1] === "MachineName" ||
          chain[chain.length - 1] === "UserName" ||
          chain[chain.length - 1] === "UserDomainName" ||
          chain[chain.length - 1] === "CurrentDirectory"),
    )
  ) {
    return refusal(
      "reads-the-environment",
      "It reads the environment it runs in, so its result would change between runs.",
    );
  }
  if (
    facts.chains.some((chain) => chainReaches(chain, "File") || chainReaches(chain, "Directory")) ||
    someInvocation((inv) => reaches(inv, "File") || reaches(inv, "Directory")) ||
    facts.creations.some((type) => FILESYSTEM_CREATIONS.has(type))
  ) {
    return refusal(
      "touches-filesystem",
      "It reads or writes files, so it cannot be tested on inputs alone.",
    );
  }
  if (
    someInvocation(
      (inv) =>
        (reaches(inv, "Assembly") &&
          (inv.name === "Load" || inv.name === "LoadFrom" || inv.name === "LoadFile")) ||
        (reaches(inv, "Activator") && inv.name === "CreateInstance") ||
        (reaches(inv, "Type") && inv.name === "GetType") ||
        (reaches(inv, "Process") && inv.name === "Start"),
    ) ||
    facts.creations.some((type) => type === "Process")
  ) {
    return refusal(
      "loads-code",
      "It reaches for code or the surrounding program outside itself, so it cannot be tested on inputs alone.",
    );
  }
  if (someInvocation((inv) => inv.chain !== null && inv.chain.length === 0 && inv.name === "Eval")) {
    return refusal(
      "dynamic-code",
      "It builds code while it runs, so what it does cannot be read from its inputs.",
    );
  }
  if (
    facts.chains.some(
      (chain) =>
        chainReaches(chain, "Console") &&
        (chain[chain.length - 1] === "Out" || chain[chain.length - 1] === "Error"),
    ) ||
    someInvocation(
      (inv) =>
        (inv.name === "Write" || inv.name === "WriteLine") &&
        (reaches(inv, "Console") || reaches(inv, "Debug") || reaches(inv, "Trace")),
    )
  ) {
    return refusal(
      "writes-output",
      "It writes output as it runs, which is a side effect BlindMerge cannot test on inputs alone.",
    );
  }
  if (
    facts.chains.some((chain) => chainReaches(chain, "Console") && chain[chain.length - 1] === "In") ||
    someInvocation(
      (inv) =>
        reaches(inv, "Console") &&
        (inv.name === "ReadLine" || inv.name === "Read" || inv.name === "ReadKey"),
    )
  ) {
    return refusal(
      "reads-input",
      "It reads input while it runs, so its result is not decided by its arguments.",
    );
  }
  if (someInvocation((inv) => reaches(inv, "Environment") && inv.name === "SetEnvironmentVariable")) {
    return refusal(
      "touches-shared-state",
      "It changes state outside itself, so it cannot be tested on inputs alone.",
    );
  }
  if (someInvocation((inv) => inv.name === "GetType")) {
    return refusal(
      "climbs-prototype-chain",
      "It reaches beyond its own values, so it cannot be tested on inputs alone.",
    );
  }
  const kind: SourceKind = shape.kind;
  return { ok: true, name: shape.name, kind };
}
