// The values stage for C#: the battery of concrete inputs a
// C# method is tested against, in the shared Battery shape
// src/battery/generate.ts defines.
//
// What is shared and what is not, stated plainly. The battery's
// case shapes, its cap and its accounting are the engine's. The
// values themselves are C#'s, and unlike Python's battery, which
// picks a baseline from the parameter's name because Python
// parameters carry no declared type, this stage reads each
// parameter's DECLARED type from the C# parse tree and generates
// the baseline and the probes for that type: an int parameter
// gets numbers a C# int can hold, a string parameter gets
// strings, a DateTime parameter gets an ISO date-and-time string
// the harness marshals onto DateTime, and so on. The values are
// plain JavaScript values in the shared tagged encoding
// (src/runner/serialize.ts); the harness
// (src/runner/csharp-harness-source.ts) marshals each one onto
// the declared type, and a value that cannot become the declared
// type makes its case could-not-run, never held and never broke.
// That rule shapes the probe table: a probe is only generated
// when it is a value the type can meaningfully be stressed with
// (no NaN probe for an int parameter, where NaN has no int form;
// the null probe is generated for every parameter, because for a
// non-nullable value type its could-not-run row is itself the
// record that null cannot reach the method).
//
// And generation here is the standard battery only: the baseline
// call plus one-at-a-time probes per parameter. The targeted
// cases, the ones aimed at a specific extracted assumption, are
// not built here: counts.targeted is always zero, by
// construction, the same honesty the Python battery records.
// The C# extractor's claims are scored directly by the benchmark
// gate (card 183); wiring its entries into targeted battery
// cases is separate work, not something this stage claims.
//
// Parameters are read from the C# parse tree. A parameter's
// baseline is its literal default when the declaration gives one
// this reader can evaluate (a number, a string, a character,
// true, false, null, or a negated number); otherwise the neutral
// value for its declared type, the table in baselineFor below.

import type Parser from "tree-sitter";
import { parseCSharpMethod, walkCSharp } from "../parser/csharp.js";
import {
  analyseCSharpSource,
  checkCSharpPurity,
} from "../runner/purity-csharp.js";
import { runCSharpCases } from "../runner/csharp.js";
import type { CSharpRunOptions } from "../runner/csharp.js";
import type {
  Battery,
  BatteryCase,
  GenerateOptions,
} from "./generate.js";
import { BATTERY_CAP } from "./generate.js";
import type { FunctionResult } from "../runner/sandbox.js";

// The shape of one declared C# type, as the battery needs it:
// the kind of value the type holds, and the inner shapes for the
// kinds that wrap another type.
interface CSharpTypeShape {
  kind:
    | "integral" | "real" | "decimal" | "bool" | "string" | "char"
    | "datetime" | "timespan" | "guid" | "bigint" | "object"
    | "collection" | "dictionary" | "nullable" | "unknown";
  // For an integral type, the largest value the huge probe uses:
  // the type's own maximum, capped at the largest integer a JSON
  // number carries exactly for the 64-bit types.
  huge?: number;
  // The wrapped type: a collection's element, a dictionary's
  // value, a nullable's underlying type.
  inner?: CSharpTypeShape;
  // For a dictionary, whether its keys are text (the probe
  // object's key is then "a"; a numeric key type gets "1", which
  // the harness reads back as the key value).
  keyIsText?: boolean;
  // For a collection, the member that reads how many elements
  // it holds: "Length" for an array, "Count" for the named
  // collection types. Absent where the shape carries neither:
  // IEnumerable<T> has no such member (only LINQ's Count()
  // method reaches it), and the guard stage must not offer a
  // line naming a member the type does not have.
  countMember?: "Length" | "Count";
}

export interface CSharpParam {
  name: string;
  // The declared type's text, as written.
  type: string;
  shape: CSharpTypeShape;
  hasDefault: boolean;
  // The literal default's value, when the declaration gives one
  // this reader evaluates. Undefined when there is no default or
  // the default is not a literal this reader evaluates.
  defaultValue: unknown;
}

export interface CSharpFunctionShape {
  name: string;
  params: CSharpParam[];
}

// The largest integer a JSON number carries exactly.
const MAX_SAFE = 9007199254740991;

const INTEGRAL_HUGE: Record<string, number> = {
  byte: 255,
  sbyte: 127,
  short: 32767,
  ushort: 65535,
  int: 2147483647,
  uint: 4294967295,
  long: MAX_SAFE,
  ulong: MAX_SAFE,
  // The framework spellings of the same types.
  Byte: 255,
  SByte: 127,
  Int16: 32767,
  UInt16: 65535,
  Int32: 2147483647,
  UInt32: 4294967295,
  Int64: MAX_SAFE,
  UInt64: MAX_SAFE,
};

const COLLECTION_NAMES = new Set([
  "List", "IList", "IEnumerable", "ICollection", "IReadOnlyList",
  "IReadOnlyCollection", "HashSet", "ISet", "Collection", "Queue",
  "Stack", "LinkedList", "SortedSet", "ObservableCollection",
]);

const DICTIONARY_NAMES = new Set([
  "Dictionary", "IDictionary", "IReadOnlyDictionary", "SortedDictionary",
]);

// Classify a named (non-generic, non-array) type by its simple
// name: the last segment of a qualified name, or the identifier
// itself.
function classifyNamedType(simpleName: string): CSharpTypeShape {
  if (simpleName === "String") return { kind: "string" };
  if (simpleName === "Boolean") return { kind: "bool" };
  if (simpleName === "Char") return { kind: "char" };
  if (simpleName === "Double" || simpleName === "Single") return { kind: "real" };
  if (simpleName === "Decimal") return { kind: "decimal" };
  if (simpleName === "Object") return { kind: "object" };
  if (simpleName === "DateTime" || simpleName === "DateTimeOffset") {
    return { kind: "datetime" };
  }
  if (simpleName === "TimeSpan") return { kind: "timespan" };
  if (simpleName === "Guid") return { kind: "guid" };
  if (simpleName === "BigInteger") return { kind: "bigint" };
  const huge = INTEGRAL_HUGE[simpleName];
  if (huge !== undefined) return { kind: "integral", huge };
  // Anything else is a type this stage cannot build values for:
  // an enum (whose members it cannot name from the method's own
  // source) or a user-defined type. Its baseline is null, which
  // a reference type accepts and a value type turns away as
  // could-not-run; either answer is the honest one.
  return { kind: "unknown" };
}

// Classify the type node of one parameter.
function classifyType(node: Parser.SyntaxNode): CSharpTypeShape {
  switch (node.type) {
    case "predefined_type": {
      const text = node.text;
      const huge = INTEGRAL_HUGE[text];
      if (huge !== undefined) return { kind: "integral", huge };
      switch (text) {
        case "string": return { kind: "string" };
        case "bool": return { kind: "bool" };
        case "char": return { kind: "char" };
        case "float":
        case "double": return { kind: "real" };
        case "decimal": return { kind: "decimal" };
        case "object":
        case "dynamic": return { kind: "object" };
        default: return { kind: "unknown" };
      }
    }
    case "nullable_type": {
      const inner = node.childForFieldName("type");
      return { kind: "nullable", inner: inner !== null ? classifyType(inner) : { kind: "unknown" } };
    }
    case "array_type": {
      // A rank with a comma is a multi-dimensional array, which
      // the harness's flat list cannot fill; it classifies as
      // unknown rather than pretending to be a list.
      const rank = node.childForFieldName("rank");
      if (rank !== null && rank.text.includes(",")) return { kind: "unknown" };
      const element = node.childForFieldName("type");
      return {
        kind: "collection",
        countMember: "Length",
        inner: element !== null ? classifyType(element) : { kind: "unknown" },
      };
    }
    case "generic_name": {
      const nameNode = node.namedChildren.find((child) => child.type === "identifier");
      const name = nameNode !== undefined ? nameNode.text : "";
      const argsList = node.namedChildren.find((child) => child.type === "type_argument_list");
      const args = argsList !== undefined ? argsList.namedChildren : [];
      if (name === "Nullable" && args.length === 1) {
        return { kind: "nullable", inner: classifyType(args[0]!) };
      }
      if (COLLECTION_NAMES.has(name) && args.length === 1) {
        // Every named collection shape carries a Count property
        // except IEnumerable<T>, which has no count member at
        // all (LINQ's Count() is a method, not a member), so it
        // records none.
        return name === "IEnumerable"
          ? { kind: "collection", inner: classifyType(args[0]!) }
          : { kind: "collection", countMember: "Count", inner: classifyType(args[0]!) };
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
    case "qualified_name": {
      const nameNode = node.childForFieldName("name");
      return classifyNamedType(nameNode !== null ? nameNode.text : node.text);
    }
    case "identifier":
    case "identifier_name":
      return classifyNamedType(node.text);
    default:
      return { kind: "unknown" };
  }
}

// Read a literal default expression's value, or undefined when
// the expression is not a literal this reader evaluates (a name,
// a call, a new expression, an interpolated string). Returning
// undefined for "not a literal" is unambiguous here because a
// literal null default reads as null, never undefined.
function literalValue(node: Parser.SyntaxNode): unknown {
  switch (node.type) {
    case "integer_literal": {
      const text = node.text.replace(/_/g, "").replace(/[uUlL]+$/, "");
      try {
        const big = BigInt(text);
        return big <= BigInt(MAX_SAFE) && big >= -BigInt(MAX_SAFE) ? Number(big) : big;
      } catch {
        return undefined;
      }
    }
    case "real_literal": {
      const parsed = Number.parseFloat(node.text.replace(/_/g, "").replace(/[fFdDmM]+$/, ""));
      return Number.isNaN(parsed) ? undefined : parsed;
    }
    case "string_literal": {
      // Plain quoted strings only: every content part a literal
      // content node. An interpolation part makes it not a
      // literal this reader evaluates.
      const parts: string[] = [];
      for (const child of node.namedChildren) {
        if (child.type !== "string_literal_content") return undefined;
        parts.push(child.text);
      }
      const inner = parts.join("");
      if (inner.includes("\\")) {
        return inner
          .replace(/\\n/g, "\n")
          .replace(/\\t/g, "\t")
          .replace(/\\r/g, "\r")
          .replace(/\\\\/g, "\\")
          .replace(/\\'/g, "'")
          .replace(/\\"/g, '"')
          .replace(/\\0/g, "\0");
      }
      return inner;
    }
    case "character_literal": {
      const parts: string[] = [];
      for (const child of node.namedChildren) {
        if (child.type !== "character_literal_content") return undefined;
        parts.push(child.text);
      }
      let inner = parts.join("");
      if (inner.startsWith("\\") && inner.length >= 2) {
        const escapes: Record<string, string> = {
          n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', "0": "\0",
        };
        const resolved = escapes[inner[1]!];
        if (resolved === undefined || inner.length !== 2) return undefined;
        inner = resolved;
      }
      return inner.length === 1 ? inner : undefined;
    }
    case "boolean_literal":
      return node.text === "true";
    case "null_literal":
      return null;
    case "prefix_unary_expression": {
      if (!node.text.startsWith("-")) return undefined;
      const operand = node.namedChildren[0];
      if (operand === undefined) return undefined;
      const inner = literalValue(operand);
      if (typeof inner === "number") return -inner;
      if (typeof inner === "bigint") return -inner;
      return undefined;
    }
    default:
      return undefined;
  }
}

// The parameters one parameter_list binds, with each one's
// declared type and literal default where given.
function readParams(parameters: Parser.SyntaxNode | null): CSharpParam[] {
  const params: CSharpParam[] = [];
  if (parameters === null) return params;
  for (const child of parameters.namedChildren) {
    if (child.type !== "parameter") continue;
    const nameNode = child.childForFieldName("name");
    const typeNode = child.childForFieldName("type");
    if (nameNode === null || typeNode === null) continue;
    // The default expression, when the declaration gives one, is
    // the named child that is neither the type, the name, a
    // modifier nor an attribute list.
    let defaultValue: unknown;
    let hasDefault = false;
    for (const inner of child.namedChildren) {
      if (inner === typeNode || inner === nameNode) continue;
      if (inner.type === "modifier" || inner.type === "attribute_list") continue;
      hasDefault = true;
      defaultValue = literalValue(inner);
    }
    params.push({
      name: nameNode.text,
      type: typeNode.text.replace(/\s+/g, " ").trim(),
      shape: classifyType(typeNode),
      hasDefault,
      defaultValue,
    });
  }
  return params;
}

// The method's name and parameters, read from its own source:
// the method declaration the purity screen's analysis names.
// Null when the source is not a single analysable method.
export function readCSharpFunctionShape(source: string): CSharpFunctionShape | null {
  const analysis = analyseCSharpSource(source);
  if (!analysis.ok) return null;
  const tree = parseCSharpMethod(source);
  const methods: Parser.SyntaxNode[] = [];
  walkCSharp(tree.rootNode, (node) => {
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

// The neutral baseline for a parameter of the given type shape
// with no usable literal default: a value squarely inside the
// type, chosen so the baseline call is one the method can
// meaningfully answer. See the header: a starting point, not an
// inference; the probes matter more than the baseline.
function baselineFor(shape: CSharpTypeShape): unknown {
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
    case "datetime":
      // An ISO date-and-time string: the form the harness parses
      // onto DateTime and DateTimeOffset.
      return "2026-01-15T00:00:00.000Z";
    case "timespan":
      return "01:30:00";
    case "guid":
      return "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
    case "bigint":
      return 10n;
    case "object":
      return 10;
    case "nullable":
      return baselineFor(shape.inner ?? { kind: "unknown" });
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
// value] triples: the standard stresses for its declared type.
// Probe names fit the battery's standard-case id shape
// (<fn>:standard:<param>:<probe>), the same shape the
// JavaScript guard suggester reads, and the input classes are
// the shared ones the guard stage templates key on.
function probesFor(
  shape: CSharpTypeShape,
  baseline: unknown,
): Array<[string, string | null, unknown]> {
  if (shape.kind === "nullable") {
    // A nullable parameter takes the null probe (its own stress)
    // plus the underlying type's probes.
    const inner = probesFor(shape.inner ?? { kind: "unknown" }, baseline);
    return inner.some(([probe]) => probe === "null")
      ? inner
      : [["null", "none-input", null], ...inner];
  }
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
    case "datetime":
      probes.push(["boundary", null, "2026-01-31T00:00:00.000Z"]);
      break;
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

export interface CSharpGenerateOptions extends GenerateOptions {
  runner?: CSharpRunOptions;
}

// Generate the C# battery for one method's source.
export function generateCSharpBattery(
  source: string,
  options: CSharpGenerateOptions = {},
): Battery {
  const cap = options.cap ?? BATTERY_CAP;
  const screen = checkCSharpPurity(source);
  const shape = screen.ok ? readCSharpFunctionShape(source) : null;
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

  const baselineArgs = shape.params.map((param) =>
    param.defaultValue !== undefined ? param.defaultValue : baselineFor(param.shape),
  );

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

// Run the C# battery and return both halves, mirroring
// src/battery/generate.ts's runBattery. The harness runner
// names its method explicitly, so the battery's function name
// is handed to it; a battery that could not be generated lands
// as the rejected result the runner would have returned.
export async function runCSharpBattery(
  source: string,
  options: CSharpGenerateOptions = {},
): Promise<{ battery: Battery; result: FunctionResult }> {
  const battery = generateCSharpBattery(source, options);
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
  const result = await runCSharpCases(
    source,
    battery.functionName,
    battery.cases,
    options.runner ?? {},
  );
  return { battery, result };
}
