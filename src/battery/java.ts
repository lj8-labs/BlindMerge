// The values stage for Java: the battery of concrete inputs a
// Java method is tested against, in the shared Battery shape
// src/battery/generate.ts defines.
//
// What is shared and what is not, stated plainly. The battery's
// case shapes, its cap and its accounting are the engine's. The
// values themselves are Java's, and like C#'s battery (and
// unlike Python's, which picks a baseline from the parameter's
// name because Python parameters carry no declared type), this
// stage reads each parameter's DECLARED type from the Java
// parse tree and generates the baseline and the probes for
// that type: an int parameter gets numbers a Java int can
// hold, a String parameter gets strings, a Calendar parameter
// gets an epoch-millis number the harness marshals onto
// Calendar, and so on. The values are plain JavaScript values
// in the shared tagged encoding (src/runner/serialize.ts); the
// harness (src/runner/java-harness-source.ts) marshals each
// one onto the declared type, and a value that cannot become
// the declared type makes its case could-not-run, never held
// and never broke. That rule shapes the probe table: a probe
// is only generated when it is a value the type can
// meaningfully be stressed with (no NaN probe for an int
// parameter, where NaN has no int form; the null probe is
// generated for every parameter, because for a primitive type
// its could-not-run row is itself the record that null cannot
// reach the method).
//
// Two marshalling facts shape the date values. A
// java.util.Date or java.util.Calendar parameter crosses as
// epoch millis (a JSON number), the form the harness decodes
// and the corpus's own checks use; a java.time.LocalDate or
// LocalDateTime parameter crosses as an ISO date string, the
// form those types print and parse.
//
// And generation here is the standard battery only: the
// baseline call plus one-at-a-time probes per parameter. The
// targeted cases, the ones aimed at a specific extracted
// assumption, are not built here: counts.targeted is always
// zero, by construction, the same honesty the Python and C#
// batteries record. The Java extractor's claims are scored
// directly by the benchmark gate (card 182); wiring its
// entries into targeted battery cases is separate work, not
// something this stage claims.
//
// Parameters are read from the Java parse tree. Java gives a
// parameter no literal default, so a parameter's baseline is
// always the neutral value for its declared type, the table
// in baselineFor below. A varargs parameter (int... rest) is
// read as an array of its element type, which is what the
// harness marshals a list onto.

import type Parser from "tree-sitter";
import { parseJavaMethod, walkJava } from "../parser/java.js";
import {
  analyseJavaSource,
  checkJavaPurity,
} from "../runner/purity-java.js";
import { runJavaCases } from "../runner/java.js";
import type { JavaRunOptions } from "../runner/java.js";
import type {
  Battery,
  BatteryCase,
  GenerateOptions,
} from "./generate.js";
import { BATTERY_CAP } from "./generate.js";
import type { FunctionResult } from "../runner/sandbox.js";

// The shape of one declared Java type, as the battery needs
// it: the kind of value the type holds, and the inner shapes
// for the kinds that wrap another type.
interface JavaTypeShape {
  kind:
    | "integral" | "real" | "decimal" | "bool" | "string" | "char"
    | "date" | "localdate" | "bigint" | "object"
    | "array" | "collection" | "dictionary" | "unknown";
  // For an integral type, the largest value the huge probe
  // uses: the type's own maximum, capped at the largest
  // integer a JSON number carries exactly for the 64-bit type.
  huge?: number;
  // The wrapped type: an array's or collection's element, a
  // dictionary's value.
  inner?: JavaTypeShape;
  // For a dictionary, whether its keys are text (the probe
  // object's key is then "a"; a numeric key type gets "1",
  // which the harness reads back as the key value).
  keyIsText?: boolean;
  // For an array, the member that reads how many elements it
  // holds: "length", a field every Java array carries. Absent
  // for collections and dictionaries: their count is the
  // size() method, not a member, and the guard stage reads
  // the shape itself when it needs that line.
  countMember?: "length";
}

export interface JavaParam {
  name: string;
  // The declared type's text, as written.
  type: string;
  shape: JavaTypeShape;
}

export interface JavaFunctionShape {
  name: string;
  params: JavaParam[];
}

// The largest integer a JSON number carries exactly.
const MAX_SAFE = 9007199254740991;

const INTEGRAL_HUGE: Record<string, number> = {
  byte: 127,
  short: 32767,
  int: 2147483647,
  long: MAX_SAFE,
  // The wrapper spellings of the same types.
  Byte: 127,
  Short: 32767,
  Integer: 2147483647,
  Long: MAX_SAFE,
};

const COLLECTION_NAMES = new Set([
  "List", "ArrayList", "LinkedList", "Collection", "Iterable",
  "Set", "HashSet", "TreeSet", "LinkedHashSet", "SortedSet",
  "Queue", "Deque", "ArrayDeque", "Stack", "Vector",
]);

const DICTIONARY_NAMES = new Set([
  "Map", "HashMap", "TreeMap", "LinkedHashMap", "SortedMap",
  "NavigableMap", "Hashtable",
]);

// Classify a named (non-generic, non-array) type by its
// simple name: the last segment of a qualified name, or the
// identifier itself.
function classifyNamedType(simpleName: string): JavaTypeShape {
  if (simpleName === "String") return { kind: "string" };
  if (simpleName === "Boolean") return { kind: "bool" };
  if (simpleName === "Character") return { kind: "char" };
  if (simpleName === "Double" || simpleName === "Float") return { kind: "real" };
  if (simpleName === "BigDecimal") return { kind: "decimal" };
  if (simpleName === "Object") return { kind: "object" };
  if (simpleName === "Date" || simpleName === "Calendar") return { kind: "date" };
  if (simpleName === "LocalDate" || simpleName === "LocalDateTime") {
    return { kind: "localdate" };
  }
  if (simpleName === "BigInteger") return { kind: "bigint" };
  const huge = INTEGRAL_HUGE[simpleName];
  if (huge !== undefined) return { kind: "integral", huge };
  // Anything else is a type this stage cannot build values
  // for: an enum (whose constants it cannot name from the
  // method's own source) or a user-defined type. Its baseline
  // is null, which a reference type accepts and the harness
  // turns away as could-not-run where it cannot; either
  // answer is the honest one.
  return { kind: "unknown" };
}

// The simple name of a type node that names a type: the
// identifier itself, or the last segment of a scoped name.
function simpleNameOf(node: Parser.SyntaxNode): string {
  if (node.type === "scoped_type_identifier") {
    const segments = node.text.split(".");
    return segments[segments.length - 1] ?? node.text;
  }
  return node.text;
}

// Classify the type node of one parameter.
function classifyType(node: Parser.SyntaxNode): JavaTypeShape {
  switch (node.type) {
    case "integral_type": {
      // byte, short, int, long and char share this node type;
      // the text is the keyword itself.
      if (node.text === "char") return { kind: "char" };
      const huge = INTEGRAL_HUGE[node.text];
      return huge !== undefined ? { kind: "integral", huge } : { kind: "unknown" };
    }
    case "floating_point_type":
      return { kind: "real" };
    case "boolean_type":
      return { kind: "bool" };
    case "array_type": {
      // The element type is the first named child; the
      // dimensions node follows it. A multi-dimensional array
      // (whose element is itself an array type) classifies as
      // unknown rather than pretending to be a flat list the
      // harness cannot fill.
      const element = node.namedChildren.find((child) => child.type !== "dimensions");
      if (element === undefined || element.type === "array_type") return { kind: "unknown" };
      return { kind: "array", countMember: "length", inner: classifyType(element) };
    }
    case "generic_type": {
      const base = node.namedChildren.find((child) => child.type !== "type_arguments");
      const argsList = node.namedChildren.find((child) => child.type === "type_arguments");
      const args = argsList !== undefined ? argsList.namedChildren : [];
      const name = base !== undefined ? simpleNameOf(base) : "";
      if (COLLECTION_NAMES.has(name) && args.length === 1) {
        return { kind: "collection", inner: classifyType(args[0]!) };
      }
      if (DICTIONARY_NAMES.has(name) && args.length === 2) {
        const keyShape = classifyType(args[0]!);
        return {
          kind: "dictionary",
          inner: classifyType(args[1]!),
          keyIsText: keyShape.kind === "string" || keyShape.kind === "object",
        };
      }
      return { kind: "unknown" };
    }
    case "type_identifier":
    case "scoped_type_identifier":
      return classifyNamedType(simpleNameOf(node));
    default:
      return { kind: "unknown" };
  }
}

// The parameters one formal_parameters node binds, with each
// one's declared type. A varargs (spread) parameter reads as
// an array of its element type, the shape the harness
// marshals a list onto.
function readParams(parameters: Parser.SyntaxNode | null): JavaParam[] {
  const params: JavaParam[] = [];
  if (parameters === null) return params;
  for (const child of parameters.namedChildren) {
    if (child.type === "formal_parameter") {
      const nameNode = child.childForFieldName("name");
      const typeNode = child.childForFieldName("type");
      if (nameNode === null || typeNode === null) continue;
      params.push({
        name: nameNode.text,
        type: typeNode.text.replace(/\s+/g, " ").trim(),
        shape: classifyType(typeNode),
      });
    } else if (child.type === "spread_parameter") {
      const declarator = child.namedChildren.find((inner) => inner.type === "variable_declarator");
      const typeNode = child.namedChildren.find((inner) => inner.type !== "variable_declarator");
      if (declarator === undefined || typeNode === undefined) continue;
      const nameNode = declarator.childForFieldName("name");
      if (nameNode === null) continue;
      params.push({
        name: nameNode.text,
        type: `${typeNode.text.replace(/\s+/g, " ").trim()}...`,
        shape: { kind: "array", countMember: "length", inner: classifyType(typeNode) },
      });
    }
  }
  return params;
}

// The method's name and parameters, read from its own source:
// the method declaration the purity screen's analysis names.
// Null when the source is not a single analysable method.
export function readJavaFunctionShape(source: string): JavaFunctionShape | null {
  const analysis = analyseJavaSource(source);
  if (!analysis.ok) return null;
  const tree = parseJavaMethod(source);
  const methods: Parser.SyntaxNode[] = [];
  walkJava(tree.rootNode, (node) => {
    if (node.type === "method_declaration") {
      const nameNode = node.childForFieldName("name");
      if (nameNode !== null && nameNode.text === analysis.name) methods.push(node);
    }
  });
  const fn: Parser.SyntaxNode | null = methods[0] ?? null;
  if (fn === null) return null;
  const parameters = fn.childForFieldName("parameters");
  return { name: analysis.name, params: readParams(parameters) };
}

// The neutral baseline for a parameter of the given type
// shape: a value squarely inside the type, chosen so the
// baseline call is one the method can meaningfully answer.
// See the header: a starting point, not an inference; the
// probes matter more than the baseline.
function baselineFor(shape: JavaTypeShape): unknown {
  switch (shape.kind) {
    case "integral":
      return 10;
    case "real":
    case "decimal":
      return 10.5;
    case "bool":
      return true;
    case "string":
      return "Ada Lovelace";
    case "char":
      return "A";
    case "date":
      // Epoch millis for 2026-01-15T00:00:00Z: the form the
      // harness decodes onto Date and Calendar.
      return Date.UTC(2026, 0, 15);
    case "localdate":
      // An ISO date string: the form LocalDate and
      // LocalDateTime print and parse.
      return "2026-01-15";
    case "bigint":
      return 10n;
    case "object":
      return 10;
    case "array":
    case "collection": {
      const element = shape.inner ?? { kind: "unknown" };
      if (element.kind === "integral" || element.kind === "real" || element.kind === "decimal") {
        return [1, 2, 3];
      }
      if (element.kind === "string" || element.kind === "char") return ["a", "b", "c"];
      if (element.kind === "bool") return [true, false, true];
      const single = baselineFor(element);
      return [single, single, single];
    }
    case "dictionary": {
      const value = shape.inner ?? { kind: "unknown" };
      const entry = value.kind === "integral" || value.kind === "real" || value.kind === "decimal"
        ? 1
        : baselineFor(value);
      return { [shape.keyIsText ? "a" : "1"]: entry };
    }
    default:
      return null;
  }
}

// The probes for one parameter, as [probe name, input class,
// value] triples: the standard stresses for its declared
// type. Probe names fit the battery's standard-case id shape
// (<fn>:standard:<param>:<probe>), the same shape the
// JavaScript guard suggester reads, and the input classes are
// the shared ones the guard stage templates key on.
function probesFor(
  shape: JavaTypeShape,
  baseline: unknown,
): Array<[string, string | null, unknown]> {
  const probes: Array<[string, string | null, unknown]> = [["null", "none-input", null]];
  switch (shape.kind) {
    case "integral":
      probes.push(["zero", "zero-input", 0]);
      probes.push(["negative", "negative-number", -1]);
      probes.push(["huge", null, shape.huge ?? MAX_SAFE]);
      break;
    case "real":
      probes.push(["zero", "zero-input", 0]);
      probes.push(["negative", "negative-number", -1]);
      probes.push(["nan", "nan-input", NaN]);
      probes.push(["infinity", "infinite-input", Infinity]);
      break;
    case "decimal":
      probes.push(["zero", "zero-input", 0]);
      probes.push(["negative", "negative-number", -1]);
      break;
    case "bool":
      probes.push(["boundary", null, !(baseline as boolean)]);
      break;
    case "string":
      probes.push(["empty", "empty-string", ""]);
      probes.push(["repeated-space", "repeated-space", "a  b"]);
      break;
    case "char":
      probes.push(["boundary", null, baseline === "Z" ? "A" : "Z"]);
      break;
    case "date":
      probes.push(["boundary", null, Date.UTC(2026, 0, 31)]);
      break;
    case "localdate":
      probes.push(["boundary", null, "2026-01-31"]);
      break;
    case "array":
    case "collection":
      probes.push(["empty", "empty-list", []]);
      break;
    case "dictionary":
      probes.push(["empty", "empty-dict", {}]);
      break;
    default:
      break;
  }
  return probes;
}

export interface JavaGenerateOptions extends GenerateOptions {
  runner?: JavaRunOptions;
}

// Generate the Java battery for one method's source.
export function generateJavaBattery(
  source: string,
  options: JavaGenerateOptions = {},
): Battery {
  const cap = options.cap ?? BATTERY_CAP;
  const screen = checkJavaPurity(source);
  const shape = screen.ok ? readJavaFunctionShape(source) : null;
  if (!screen.ok || shape === null) {
    return {
      functionName: screen.name ?? null,
      testable: false,
      status: "not testable",
      rejectionCode: screen.ok ? "unsupported-shape" : screen.code,
      rejectionReason: screen.ok
        ? "The function's shape could not be read."
        : screen.reason,
      cap,
      total: 0,
      generated: 0,
      truncated: false,
      counts: { targeted: 0, standard: 0, custom: 0 },
      cases: [],
      baselineArgs: [],
    };
  }

  const baselineArgs = shape.params.map((param) => baselineFor(param.shape));

  const all: BatteryCase[] = [];
  all.push({
    id: `${shape.name}:standard:baseline`,
    assumption: "",
    args: [...baselineArgs],
    kind: "standard",
  });
  shape.params.forEach((param, index) => {
    for (const [probe, inputClass, value] of probesFor(param.shape, baselineArgs[index])) {
      const args = [...baselineArgs];
      args[index] = value;
      all.push({
        id: `${shape.name}:standard:${param.name}:${probe}`,
        assumption: "",
        args,
        kind: "standard",
        ...(inputClass !== null ? { inputClass } : {}),
        probe,
        param: param.name,
      });
    }
  });
  if (options.customInputs !== undefined) {
    if (!Array.isArray(options.customInputs)) {
      throw new TypeError("customInputs must be a list of argument lists");
    }
    options.customInputs.forEach((args, index) => {
      all.push({
        id: `${shape.name}:custom:${index}`,
        assumption: "",
        args,
        kind: "custom",
      });
    });
  }

  const total = all.length;
  const cases = all.slice(0, cap);
  return {
    functionName: shape.name,
    testable: true,
    status: "battery generated",
    rejectionCode: null,
    rejectionReason: null,
    cap,
    total,
    generated: cases.length,
    truncated: total > cases.length,
    counts: {
      targeted: 0,
      standard: cases.filter((entry) => entry.kind === "standard").length,
      custom: cases.filter((entry) => entry.kind === "custom").length,
    },
    cases,
    baselineArgs,
  };
}

// Run the Java battery and return both halves, mirroring
// src/battery/generate.ts's runBattery. The harness runner
// names its method explicitly, so the battery's function name
// is handed to it; a battery that could not be generated lands
// as the rejected result the runner would have returned.
export async function runJavaBattery(
  source: string,
  options: JavaGenerateOptions = {},
): Promise<{ battery: Battery; result: FunctionResult }> {
  const battery = generateJavaBattery(source, options);
  if (!battery.testable || battery.functionName === null) {
    return {
      battery,
      result: {
        functionName: battery.functionName,
        rejected: true,
        rejectionCode: battery.rejectionCode,
        rejectionReason: battery.rejectionReason,
        rows: [],
        summary: { inputs: 0, assumptionsTested: 0, assumptionsHeld: 0 },
      },
    };
  }
  const result = await runJavaCases(
    source,
    battery.functionName,
    battery.cases,
    options.runner ?? {},
  );
  return { battery, result };
}
