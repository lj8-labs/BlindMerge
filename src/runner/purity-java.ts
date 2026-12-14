// The deterministic purity screen for Java: the Java half of
// src/runner/purity.js, with the same contract and the same rule
// codes where the concept matches, built the way the Python
// screen is built (src/runner/purity-python.js): fixed rules over
// the parse tree (src/parser/java.js), same answer for the same
// source. Methods that use randomness, the clock, timers, the
// network, files, the environment, code loading, process
// launching, output writing or input reading, or that reach past
// their own values, are turned away with a plain-language reason
// and are never executed.
//
// The screen's unit is one method declaration's source, the
// slice discovery cuts from a file, parsed inside a synthetic
// class body because a method has no parse outside one (see
// src/parser/java.js). The bluntness is the same as the other
// screens': the screen errs towards rejection, tests the whole
// method subtree including nested type bodies, and does not
// resolve what a name is bound to, so a pure method can be turned
// away for a local class or variable that shares a covered type's
// name (a local type called Files whose member is reached reads
// as the JDK's Files). What a name is bound to is discovery's
// question, not the screen's; the screen only judges the method's
// own text. Two allowances are recorded so they are not mistaken
// for oversights: Math members other than random are pure (the
// JDK's Math has no other impure member), and building a path
// value (new File(...), Paths.get(...)) touches no file, the
// mirror of the Python screen's pure os.path allowance; reading
// or writing through those values is what the filesystem rule
// covers.

import type Parser from "tree-sitter";
import { parseJavaMethod, walkJava } from "../parser/java.js";
import type { PurityResult, SourceAnalysis, SourceKind } from "./purity.js";

// The parameter names a formal_parameters node binds, in order:
// each formal parameter's name, and a varargs (spread) parameter's
// declarator name. Shared in shape with discovery's reader of the
// same node.
export function parameterNamesJava(parameters: Parser.SyntaxNode | null): string[] {
  const names: string[] = [];
  if (parameters === null) return names;
  for (const child of parameters.namedChildren) {
    if (child.type === "formal_parameter") {
      const name = child.childForFieldName("name");
      if (name !== null) names.push(name.text);
    } else if (child.type === "spread_parameter") {
      for (const inner of child.namedChildren) {
        if (inner.type === "variable_declarator") {
          const name = inner.childForFieldName("name");
          if (name !== null) names.push(name.text);
        }
      }
    }
  }
  return names;
}

// The modifier keywords a declaration carries (public, static,
// final, and so on), read from its modifiers child when it has
// one. Shared with discovery, which reads the same child.
export function modifierKeywords(node: Parser.SyntaxNode): Set<string> {
  const keywords = new Set<string>();
  for (const child of node.namedChildren) {
    if (child.type === "modifiers") {
      for (const token of child.children) keywords.add(token.type);
    }
  }
  return keywords;
}

// The method node a source's shape was read from, beside the
// shape itself. Null when the shape failed.
interface JavaShape {
  shape: SourceAnalysis;
  fn: Parser.SyntaxNode | null;
}

function analyseJavaInternal(source: string): JavaShape {
  if (typeof source !== "string" || source.trim() === "") {
    return {
      shape: { ok: false, code: "empty-source", reason: "No function was supplied." },
      fn: null,
    };
  }
  const unsupported: JavaShape = {
    shape: {
      ok: false,
      code: "unsupported-shape",
      reason: "BlindMerge could not lift this function out to test it on its own yet.",
    },
    fn: null,
  };
  const tree = parseJavaMethod(source);
  let method: Parser.SyntaxNode | null = null;
  walkJava(tree.rootNode, (current) => {
    if (method === null && current.type === "method_declaration") {
      method = current;
    }
  });
  if (method === null) return unsupported;
  const found: Parser.SyntaxNode = method;
  const name = found.childForFieldName("name");
  if (name === null) return unsupported;
  // A method with no body (abstract or native) has nothing to
  // run: the same unsupported-shape answer as a source that holds
  // no method at all.
  if (found.childForFieldName("body") === null) return unsupported;
  return { shape: { ok: true, name: name.text, kind: "declaration" }, fn: found };
}

// Reads the shape of a single Java method source: a method
// declaration (kind "declaration"). Anything else, including a
// constructor and a method with no body, is an explicit
// unsupported-shape refusal, the same answer the other screens
// give for a shape they cannot lift out.
export function analyseJavaSource(source: string): SourceAnalysis {
  return analyseJavaInternal(source).shape;
}

// ---------------------------------------------------------------------------
// Construct collection: one walk over the method's subtree.
// ---------------------------------------------------------------------------

// A member reach resolved to the plain names it is built from: a
// field access chain rooted at an identifier (System.out is
// ["System", "out"]). A reach rooted at a call, a creation or any
// other expression has no plain root and is not recorded.
function fieldAccessChain(node: Parser.SyntaxNode): string[] | null {
  const parts: string[] = [];
  let current: Parser.SyntaxNode = node;
  while (current.type === "field_access") {
    const field = current.childForFieldName("field");
    const object = current.childForFieldName("object");
    if (field === null || object === null) return null;
    parts.unshift(field.text);
    current = object;
  }
  if (current.type !== "identifier") return null;
  return [current.text, ...parts];
}

interface Invocation {
  // The object's member chain (["System", "out"] for
  // System.out.println), ["this"] for a call on this, the single
  // root name for a call on a plain name, [] for a call with no
  // object (a method of the same class), and null when the object
  // is an expression with no plain root.
  chain: string[] | null;
  name: string;
  node: Parser.SyntaxNode;
}

interface ScreenFacts {
  chains: string[][];
  invocations: Invocation[];
  creations: string[];
}

function invocationChain(node: Parser.SyntaxNode): string[] | null {
  const object = node.childForFieldName("object");
  if (object === null) return [];
  if (object.type === "this") return ["this"];
  if (object.type === "identifier") return [object.text];
  if (object.type === "field_access") return fieldAccessChain(object);
  return null;
}

// The simple name of a created type: the last dotted segment of
// the type as written, with any type arguments cut away
// (java.util.ArrayList<> reads as ArrayList).
function createdTypeName(node: Parser.SyntaxNode): string | null {
  const type = node.childForFieldName("type");
  if (type === null) return null;
  const text = type.text.split("<")[0].trim();
  const segments = text.split(".");
  const last = segments[segments.length - 1];
  return last === "" ? null : last;
}

function collectFacts(fn: Parser.SyntaxNode): ScreenFacts {
  const facts: ScreenFacts = { chains: [], invocations: [], creations: [] };
  walkJava(fn, (node) => {
    if (node.type === "field_access") {
      // Only the outermost field access of a reach is recorded;
      // its chain names every member along it.
      const parent = node.parent;
      const isInner =
        parent !== null && parent.type === "field_access" && parent.childForFieldName("object") === node;
      if (!isInner) {
        const chain = fieldAccessChain(node);
        if (chain !== null) facts.chains.push(chain);
      }
    }
    if (node.type === "method_invocation") {
      const name = node.childForFieldName("name");
      if (name !== null) {
        facts.invocations.push({ chain: invocationChain(node), name: name.text, node });
      }
    }
    if (node.type === "object_creation_expression") {
      const typeName = createdTypeName(node);
      if (typeName !== null) facts.creations.push(typeName);
    }
  });
  return facts;
}

// ---------------------------------------------------------------------------
// Rules, in the order they are judged, mirroring the Python
// screen's order. The first hit is the answer, as in the other
// screens.
// ---------------------------------------------------------------------------

const CLOCK_ROOTS = new Set([
  "LocalDate",
  "LocalDateTime",
  "LocalTime",
  "Instant",
  "ZonedDateTime",
  "OffsetDateTime",
  "OffsetTime",
  "Year",
  "YearMonth",
  "MonthDay",
  "Clock",
]);
const NETWORK_ROOTS = new Set([
  "Socket",
  "ServerSocket",
  "DatagramSocket",
  "URL",
  "URLConnection",
  "HttpURLConnection",
  "HttpClient",
]);
const NETWORK_CREATIONS = new Set(["Socket", "ServerSocket", "DatagramSocket", "URL"]);
const FILESYSTEM_CREATIONS = new Set([
  "FileInputStream",
  "FileOutputStream",
  "FileReader",
  "FileWriter",
  "RandomAccessFile",
  "PrintWriter",
  "PrintStream",
]);

// The type a member chain is rooted at, for the rules below.
// Java reaches come in two spellings: the imported spelling,
// where the type is the first segment and any later segments are
// fields (System.out is the type System and its field out), and
// the fully qualified spelling, where the package segments are
// lower case and the type is the last segment (java.util.UUID is
// the type UUID). Type names start with an upper case letter and
// package segments do not, so the type is the last segment when
// it is capitalised, and the first segment otherwise.
function typeRoot(chain: string[]): string {
  const last = chain[chain.length - 1];
  return /^[A-Z]/.test(last) ? last : chain[0];
}

function refusal(code: string, reason: string): PurityResult {
  return { ok: false, code, reason };
}

// Returns { ok: true, name, kind } or { ok: false, code, reason }:
// the same answer shape as checkPurity and checkPythonPurity.
export function checkJavaPurity(source: string): PurityResult {
  const { shape, fn } = analyseJavaInternal(source);
  if (!shape.ok) return shape;
  if (fn === null) return shape;
  const facts = collectFacts(fn);
  const someInvocation = (test: (invocation: Invocation) => boolean): boolean =>
    facts.invocations.some(test);
  const rootIs = (chain: string[] | null, root: string): boolean =>
    chain !== null && chain.length > 0 && typeRoot(chain) === root;

  if (
    someInvocation(
      (inv) =>
        (rootIs(inv.chain, "Math") && inv.name === "random") ||
        (rootIs(inv.chain, "UUID") && inv.name === "randomUUID") ||
        (rootIs(inv.chain, "ThreadLocalRandom") && inv.name === "current") ||
        (rootIs(inv.chain, "Collections") && inv.name === "shuffle"),
    ) ||
    facts.creations.some((type) => type === "Random" || type === "SecureRandom")
  ) {
    return refusal("uses-randomness", "It uses randomness, so its result would change between runs.");
  }
  if (
    someInvocation(
      (inv) =>
        (rootIs(inv.chain, "System") && (inv.name === "currentTimeMillis" || inv.name === "nanoTime")) ||
        (inv.chain !== null && inv.chain.length > 0 && CLOCK_ROOTS.has(typeRoot(inv.chain)) && inv.name === "now") ||
        (rootIs(inv.chain, "Calendar") && inv.name === "getInstance"),
    ) ||
    facts.creations.some((type) => type === "Date" || type === "GregorianCalendar")
  ) {
    return refusal("reads-the-clock", "It reads the current time, so its result would change between runs.");
  }
  if (
    someInvocation(
      (inv) =>
        (inv.name === "sleep" && (rootIs(inv.chain, "Thread") || rootIs(inv.chain, "TimeUnit"))) ||
        (inv.name === "wait" && inv.chain !== null && inv.chain.length === 0),
    )
  ) {
    return refusal(
      "uses-timers",
      "It waits while it runs, which is a side effect BlindMerge cannot test on inputs alone.",
    );
  }
  if (
    facts.chains.some((chain) => NETWORK_ROOTS.has(typeRoot(chain)) && chain.length >= 2) ||
    someInvocation((inv) => inv.chain !== null && NETWORK_ROOTS.has(typeRoot(inv.chain))) ||
    facts.creations.some((type) => NETWORK_CREATIONS.has(type))
  ) {
    return refusal("uses-network", "It reads or writes the network, so it cannot be tested on inputs alone.");
  }
  if (
    someInvocation(
      (inv) =>
        rootIs(inv.chain, "System") &&
        (inv.name === "getenv" || inv.name === "getProperty" || inv.name === "getProperties"),
    )
  ) {
    return refusal(
      "reads-the-environment",
      "It reads the environment it runs in, so its result would change between runs.",
    );
  }
  if (
    facts.chains.some((chain) => typeRoot(chain) === "Files" && chain.length >= 2) ||
    someInvocation((inv) => rootIs(inv.chain, "Files")) ||
    facts.creations.some((type) => FILESYSTEM_CREATIONS.has(type))
  ) {
    return refusal(
      "touches-filesystem",
      "It reads or writes files, so it cannot be tested on inputs alone.",
    );
  }
  if (
    facts.chains.some((chain) => typeRoot(chain) === "Runtime" && chain.length >= 2) ||
    someInvocation(
      (inv) =>
        (rootIs(inv.chain, "Class") && inv.name === "forName") ||
        inv.name === "loadClass" ||
        rootIs(inv.chain, "ClassLoader"),
    ) ||
    facts.creations.some((type) => type === "ProcessBuilder")
  ) {
    return refusal(
      "loads-code",
      "It reaches for code or the surrounding program outside itself, so it cannot be tested on inputs alone.",
    );
  }
  if (
    facts.chains.some(
      (chain) =>
        (typeRoot(chain) === "ScriptEngine" || typeRoot(chain) === "ScriptEngineManager") &&
        chain.length >= 2,
    ) ||
    someInvocation((inv) => inv.chain !== null && inv.chain.length === 0 && inv.name === "eval")
  ) {
    return refusal(
      "dynamic-code",
      "It builds code while it runs, so what it does cannot be read from its inputs.",
    );
  }
  if (
    facts.chains.some(
      (chain) => chain[0] === "System" && chain.length >= 2 && (chain[1] === "out" || chain[1] === "err"),
    ) ||
    someInvocation(
      (inv) =>
        (inv.chain !== null &&
          inv.chain.length >= 2 &&
          inv.chain[0] === "System" &&
          (inv.chain[1] === "out" || inv.chain[1] === "err")) ||
        inv.name === "printStackTrace",
    )
  ) {
    return refusal(
      "writes-output",
      "It writes output as it runs, which is a side effect BlindMerge cannot test on inputs alone.",
    );
  }
  if (
    facts.chains.some((chain) => chain[0] === "System" && chain.length >= 2 && chain[1] === "in") ||
    someInvocation((inv) => rootIs(inv.chain, "System") && inv.name === "console")
  ) {
    return refusal(
      "reads-input",
      "It reads input while it runs, so its result is not decided by its arguments.",
    );
  }
  if (someInvocation((inv) => rootIs(inv.chain, "System") && inv.name === "setProperty")) {
    return refusal(
      "touches-shared-state",
      "It changes state outside itself, so it cannot be tested on inputs alone.",
    );
  }
  if (someInvocation((inv) => inv.name === "getClass")) {
    return refusal(
      "climbs-prototype-chain",
      "It reaches beyond its own values, so it cannot be tested on inputs alone.",
    );
  }
  const kind: SourceKind = shape.kind;
  return { ok: true, name: shape.name, kind };
}
