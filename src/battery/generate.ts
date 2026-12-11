// Input battery generator for the BlindMerge engine.
//
//   generateBattery(source, options) -> a capped, deterministic list
//     of runner cases for one function
//   runBattery(source, options)      -> the battery plus the wall-ready
//     runner result from executing every case through the sandbox
//     runner (src/runner/sandbox.js)
//   batteryLine(battery)             -> the battery's size line, so the
//     cap and the count are visible wherever a proof is shown
//
// The battery consumes the extractor's entries: every
// assumption the extractor can emit has at least one targeted case
// designed to break it, built from that entry's input class. On top of
// the targeted cases sits the standard battery — empty, null, huge,
// unicode, negative, out-of-order and boundary values, plus a
// missing-field probe for object elements whose fields the body
// reads — applied per parameter where that kind of value is
// meaningful for the parameter's role and skipped where it is not
// (there is no negative form of a piece of text, and no out-of-order
// form of a single number).
//
// Everything here is a fixed rule over the source and the extractor's
// entries. There is no model call, no randomness and no clock read in
// this path: the same source always produces the same battery, case
// for case, in a fixed order — targeted cases first (extractor order),
// then user-supplied inputs, then the standard battery (parameter
// order, then the fixed probe order above).
//
// Size is capped so a proof finishes in seconds: each case runs in its
// own sandbox worker, so the cap is the budget. The cap and the final
// count travel with the battery object itself, and batteryLine states
// both in words. Targeted cases are ordered first precisely so the
// cap, when it bites, holds back standard probes and never an
// assumption's only breaking input.
//
// Cases carry no expected values: pass/fail judgement stays with the
// runner's existing rule (a row holds when the call returns, and
// breaks when it throws, times out or passes a limit). The battery's
// job is the inputs, not the verdict.
//
// Dates: a date value crosses the runner boundary as a millisecond
// timestamp number — the only date form that survives the runner's
// serialisation intact — so date-role parameters are supplied as
// fixed timestamps, each labelled at its definition below.

import { extractAssumptions } from "../extractor/extract.js";
import type { Assumption, ExtractionResult } from "../extractor/extract.js";
import { runCases } from "../runner/sandbox.js";
import type { FunctionResult, RunOptions } from "../runner/sandbox.js";
import { argsToJson } from "../runner/serialize.js";

// The battery's shapes. A parameter descriptor is the battery's
// reading of one parameter: its role, what its elements or text look
// like where that applies, and the baseline value an ordinary call
// feeds it. A battery case is a runner case plus the battery's own
// bookkeeping (its kind, and for targeted cases the input class it
// was built to break).
export type ParamRole =
  | "date" | "string" | "array" | "object"
  | "number" | "boolean" | "scalar" | "unknown";

export type ElementKind = "string" | "number" | "object";

export type Flavour = "email" | "url" | "file" | "colour" | "person-name" | "text";

export interface ParamDescriptor {
  name: string;
  role: ParamRole;
  elementKind: ElementKind | null;
  flavour: Flavour | null;
  // For an array of objects: the element shape the body expects,
  // built from the properties it reads on each element (see
  // elementBaseline). Null when the body reads no element property
  // the battery can name; the fixed { id: n } element shapes are
  // used then, exactly as before.
  elementShape: Record<string, unknown> | null;
  baseline: unknown;
}

export interface BatteryCase {
  id: string;
  assumption: string;
  args: unknown[];
  kind: "targeted" | "custom" | "standard";
  inputClass?: string;
  probe?: string;
  param?: string;
}

export interface Battery {
  functionName: string | null;
  testable: boolean;
  status: string;
  rejectionCode: string | null;
  rejectionReason: string | null;
  cap: number;
  total: number;
  generated: number;
  truncated: boolean;
  counts: { targeted: number; standard: number; custom: number };
  cases: BatteryCase[];
  baselineArgs: unknown[];
}

export interface GenerateOptions {
  cap?: number;
  customInputs?: unknown[][];
  extraction?: ExtractionResult;
  runner?: RunOptions;
}

// The context the targeted builders read: the descriptors, the
// all-baseline argument list, and the index lookups and argument
// builders over them. A builder returns a full argument list, or
// null when its shape does not fit this function.
export interface BatteryContext {
  descriptors: ParamDescriptor[];
  baselineArgs: unknown[];
  with: (index: number | null | undefined, value: unknown) => unknown[] | null;
  withMany: (pairs: Array<[number | null | undefined, unknown]>) => unknown[] | null;
  indexWhere: (predicate: (descriptor: ParamDescriptor, index: number) => boolean) => number | null;
  roleIndex: (role: ParamRole) => number | null;
  byName: (pattern: RegExp) => number | null;
  primary: (entry: { construct?: string }, roles: ParamRole[]) => number | null;
}

type TargetedBuilder = (ctx: BatteryContext, entry: Assumption) => unknown[] | null;

export const BATTERY_CAP = 24;

export const STANDARD_KINDS = Object.freeze([
  "empty", "null", "huge", "unicode", "negative", "out-of-order", "boundary",
  "missing-field",
]);

// Fixed timestamps (milliseconds since the epoch, UTC).
const DATE_BASELINE_MS = 1768435200000; // 2026-01-15
const DATE_MONTH_END_MS = 1769817600000; // 2026-01-31
const DATE_BIRTH_MS = 961027200000; // 2000-06-15
const DATE_YEAR_999_MS = -30627504000000; // 0999-06-15
const HOUR_MS = 3600000;

const HUGE_TEXT = "x".repeat(1000);
const UNICODE_TEXT = "héllo wörld 😀";

// ---------------------------------------------------------------------------
// Source reading: parameter names, roles and baselines.
// ---------------------------------------------------------------------------

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Parameter names in declaration order. Handles declarations, bound
// functions and arrows, and single-parameter arrows without parens.
// The search starts at the function definition itself: a doc comment
// before the function can hold parentheses of its own, and those are
// not a parameter list.
function parseParams(source: string): string[] {
  const text = source.trim();
  const definition = text.match(
    /function\s+[A-Za-z_$][\w$]*\s*\(|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:function\s*(?:[A-Za-z_$][\w$]*)?\s*)?\(|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*=>|^(?:async\s+)?(?:function\s*(?:[A-Za-z_$][\w$]*)?\s*)?\(|^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/,
  );
  if (!definition) return [];
  const defText = definition[0];
  const single = defText.match(/([A-Za-z_$][\w$]*)\s*=>$/);
  if (single && !defText.includes("(")) {
    // A bound single-parameter arrow: the name before the arrow is
    // the parameter when the binding name differs — the match above
    // anchored at the definition start holds the binding first, so
    // read the parameter from the text after the equals sign.
    const afterEquals = defText.slice(defText.indexOf("=") + 1).trim()
      .replace(/^async\s+/, "");
    const param = afterEquals.match(/^([A-Za-z_$][\w$]*)\s*=>$/);
    return param ? [param[1]] : [single[1]];
  }
  const open = text.indexOf("(", definition.index);
  if (open === -1) return [];
  let depth = 0;
  let close = -1;
  for (let k = open; k < text.length; k += 1) {
    if (text[k] === "(") depth += 1;
    else if (text[k] === ")") {
      depth -= 1;
      if (depth === 0) { close = k; break; }
    }
  }
  if (close === -1) return [];
  const parts: string[] = [];
  let inner = 0;
  let current = "";
  for (const ch of text.slice(open + 1, close)) {
    if ("([{".includes(ch)) inner += 1;
    if (")]}".includes(ch)) inner -= 1;
    if (ch === "," && inner === 0) { parts.push(current); current = ""; }
    else current += ch;
  }
  if (current.trim() !== "") parts.push(current);
  return parts
    .map((part) => {
      const m = part.trim().match(/^(?:\.\.\.)?([A-Za-z_$][\w$]*)/);
      return m ? m[1] : null;
    })
    .filter((name): name is string => name !== null);
}

const STRING_METHODS = [
  "split", "charAt", "trim", "trimStart", "trimEnd", "toLowerCase",
  "toUpperCase", "padStart", "padEnd", "startsWith", "endsWith",
  "replace", "replaceAll", "substring", "normalize",
];
const ARRAY_METHODS = [
  "map", "filter", "reduce", "forEach", "indexOf", "findIndex",
  "find", "flat", "flatMap", "join", "sort", "includes", "slice",
];
const DATE_METHODS = [
  "getFullYear", "getMonth", "getDate", "getDay", "getTime",
  "getHours", "getMinutes", "getSeconds", "setMonth", "setDate",
];
const KNOWN_METHODS = new Set([
  ...STRING_METHODS, ...ARRAY_METHODS, ...DATE_METHODS,
  "length", "push", "pop", "shift", "unshift", "splice", "reverse",
  "keys", "values", "entries",
]);

// The members every object inherits from Object.prototype. A body
// that reads one of these on an element is calling the inherited
// member, not reading a data field: shaping the element baseline
// with an own property of this name would shadow the member with a
// plain value (a string in place of toString, say), and the body's
// own call would then throw on an input the battery invented. These
// names never become element property paths, so a body that reads
// only such members keeps the fixed { id: n } element shapes, and a
// body that also reads real fields shapes from those fields only.
const INHERITED_MEMBERS = new Set([
  "toString", "toLocaleString", "valueOf", "hasOwnProperty",
  "isPrototypeOf", "propertyIsEnumerable",
]);

function callsMethod(source: string, param: string, methods: string[]): boolean {
  const p = escapeRegExp(param);
  return methods.some((method) =>
    new RegExp(`(?<![\\w$.])${p}\\s*\\.\\s*${method}\\s*\\(`).test(source));
}

// What kind of value a parameter is fed, read from how the body uses
// it, then from its name. One of: date, string, array, object, number,
// boolean, scalar (a value searched for inside another parameter), or
// unknown.
function inferRole(source: string, docLower: string, param: string, params: string[]): ParamRole {
  const p = escapeRegExp(param);
  const lower = param.toLowerCase();
  if (callsMethod(source, param, DATE_METHODS)) return "date";
  // A name that plainly says the value is a date outweighs the
  // arithmetic the body does with it (dates are subtracted, compared
  // and divided like numbers, but they are fed as timestamps).
  if (/(date|dob|birth|today|deadline)/.test(lower)) return "date";
  if (callsMethod(source, param, STRING_METHODS)) return "string";
  if (callsMethod(source, param, ARRAY_METHODS)) return "array";
  if (new RegExp(`(?<![\\w$.])${p}\\s*\\[`).test(source) &&
      !new RegExp(`(?<![\\w$.])${p}\\s*\\[\\s*\\d`).test(source)) {
    // Indexed by a variable key rather than a position: an object.
    if (!callsMethod(source, param, ["length"])) return "object";
  }
  if (new RegExp(`(?<![\\w$.])${p}\\s*\\.\\s*[A-Za-z_$]`).test(source)) {
    // A property read that is not a known method or length: an object.
    const props = [...source.matchAll(
      new RegExp(`(?<![\\w$.])${p}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, "g"),
    )].map((m) => m[1]);
    if (props.some((prop) => !KNOWN_METHODS.has(prop))) return "object";
    if (props.includes("length")) {
      return /text|word|string|name|sentence/.test(docLower) ? "string" : "array";
    }
  }
  if (new RegExp(`(?<![\\w$.])${p}\\s*(?:%|\\*|/|\\+|-|<|>|<=|>=)`).test(source) ||
      new RegExp(`(?:%|\\*|/|\\+|-|<|>|<=|>=)\\s*${p}\\b`).test(source) ||
      new RegExp(`Math\\s*\\.\\s*\\w+\\s*\\([^)]*\\b${p}\\b`).test(source)) {
    return "number";
  }
  for (const other of params) {
    if (other === param) continue;
    const o = escapeRegExp(other);
    if (new RegExp(`(?<![\\w$.])${o}\\s*\\.\\s*(?:indexOf|includes)\\s*\\(\\s*${p}\\b`).test(source)) {
      return "scalar";
    }
  }
  if (/^(?:is|has|can|should|flag|enabled|active)/.test(lower) ||
      new RegExp(`!\\s*${p}\\b`).test(source)) return "boolean";
  if (/(text|string|str|word|sentence|name|email|mail|url|link|href|file|path|hex|colou?r|code|title|label|message)/.test(lower)) return "string";
  if (/(list|array|arr|items|values|numbers|strings|names|users|records|entries|rows|elements)/.test(lower)) return "array";
  if (/(user|record|config|options|obj|object|data|item|entry|order|customer|person|account)/.test(lower)) return "object";
  if (/(date|dob|birth|today|now|when|time|start|end|deadline)/.test(lower)) return "date";
  if (/(^n$|num|count|total|amount|price|value|year|month|day|hour|minute|second|age|index|page|limit|size|qty|quantity|score|rate|level)/.test(lower)) return "number";
  return "unknown";
}

// For array parameters: what the elements look like.
function inferElementKind(source: string, docLower: string, param: string): ElementKind {
  const lower = param.toLowerCase();
  if (/\bemail\b/.test(source) && new RegExp(`(?<![\\w$.])${escapeRegExp(param)}\\s*\\.\\s*find`).test(source)) return "object";
  if (/(users|records|items|products|orders|customers|people)/.test(lower)) return "object";
  if (/(strings|names|words|texts|labels)/.test(lower)) return "string";
  if (/(numbers|amounts|prices|scores|ages)/.test(lower)) return "number";
  if (/parseInt|reduce\s*\(\s*\(?\s*\w+\s*,\s*\w+\s*\)?\s*=>[^)]*\+/.test(source)) return "number";
  if (/numbers|numeric|sum|total|average|mean|median/.test(docLower)) return "number";
  return "string";
}

// For string parameters: what the text holds.
function inferFlavour(source: string, param: string): Flavour {
  const lower = param.toLowerCase();
  if (/mail/.test(lower)) return "email";
  if (/(url|link|href)/.test(lower)) return "url";
  if (/(file|path)/.test(lower)) return "file";
  if (/(colou?r|hex)/.test(lower)) return "colour";
  if (/(^name$|fullname|full_name)/.test(lower)) return "person-name";
  const p = escapeRegExp(param);
  if (new RegExp(`(?<![\\w$.])${p}\\s*\\.\\s*split\\s*\\(\\s*["']/["']`).test(source)) return "url";
  if (new RegExp(`(?<![\\w$.])${p}\\s*\\.\\s*split\\s*\\(\\s*["']\\.["']`).test(source)) return "file";
  return "text";
}

const LEAF_NUMERIC = /(id|age|count|price|amount|year|qty|quantity|score|total|index|number|num)/;

function objectBaseline(source: string, param: string): Record<string, unknown> {
  const p = escapeRegExp(param);
  const out: Record<string, unknown> = {};
  const setDeep = (props: string[], leaf: unknown): void => {
    let node = out;
    for (let k = 0; k < props.length - 1; k += 1) {
      if (typeof node[props[k]] !== "object" || node[props[k]] === null) node[props[k]] = {};
      node = node[props[k]] as Record<string, unknown>;
    }
    node[props[props.length - 1]] = leaf;
  };
  for (const m of source.matchAll(
    new RegExp(`(?<![\\w$.])${p}((?:\\s*\\.\\s*[A-Za-z_$][\\w$]*)+)`, "g"),
  )) {
    const props = m[1].split(".").map((s) => s.trim()).filter(Boolean)
      .filter((prop) => !KNOWN_METHODS.has(prop));
    if (props.length === 0) continue;
    const last = props[props.length - 1];
    setDeep(props, LEAF_NUMERIC.test(last) ? 1 : "value");
  }
  if (new RegExp(`(?<![\\w$.])${p}\\s*\\[\\s*[A-Za-z_$]`).test(source)) {
    if (out.a === undefined) out.a = 1;
  }
  if (Object.keys(out).length === 0) out.id = 1;
  return out;
}

// The properties the body reads on one element of an array
// parameter, as property paths in first-read order. The element is
// named in four places: the loop variable of a for-of over the
// parameter, the callback parameter of the array methods that hand
// over one element at a time (map, filter, reduce and their kin),
// a direct index read on the parameter itself, and destructuring in
// any of those positions, which names the properties outright.
// Reads through a variable the battery cannot tie to the parameter
// are not guessed at.
function elementPropertyPaths(source: string, param: string): string[][] {
  const paths: string[][] = [];
  const seen = new Set<string>();
  const addPath = (props: string[]): void => {
    const filtered = props.filter(
      (prop) => !KNOWN_METHODS.has(prop) && !INHERITED_MEMBERS.has(prop),
    );
    if (filtered.length === 0) return;
    const key = filtered.join(".");
    if (seen.has(key)) return;
    seen.add(key);
    paths.push(filtered);
  };
  const addDestructured = (list: string): void => {
    for (const part of list.split(",")) {
      const prop = part.split(":")[0].split("=")[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(prop)) addPath([prop]);
    }
  };
  const addReadsFor = (name: string): void => {
    const n = escapeRegExp(name);
    for (const m of source.matchAll(
      new RegExp(`(?<![\\w$.])${n}((?:\\s*\\.\\s*[A-Za-z_$][\\w$]*)+)`, "g"),
    )) {
      addPath(m[1].split(".").map((s) => s.trim()).filter(Boolean));
    }
    for (const m of source.matchAll(
      new RegExp(`\\{([^{}]*)\\}\\s*=\\s*(?<![\\w$.])${n}\\b`, "g"),
    )) {
      addDestructured(m[1]);
    }
  };

  const p = escapeRegExp(param);
  const variables = new Set<string>();
  for (const m of source.matchAll(
    new RegExp(`\\bfor\\s*\\(\\s*(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s+of\\s+(?<![\\w$.])${p}\\b`, "g"),
  )) {
    variables.add(m[1]);
  }
  for (const m of source.matchAll(
    new RegExp(`\\bfor\\s*\\(\\s*(?:const|let|var)\\s*\\{([^{}]*)\\}\\s+of\\s+(?<![\\w$.])${p}\\b`, "g"),
  )) {
    addDestructured(m[1]);
  }
  // The element is the callback's first parameter, except for
  // reduce, where the accumulator comes first and the element is
  // the second.
  for (const m of source.matchAll(
    new RegExp(`(?<![\\w$.])${p}\\s*\\.\\s*(map|filter|forEach|find|findIndex|flatMap|some|every|reduce)\\s*\\(\\s*(?:async\\s+)?(?:function\\s*(?:[A-Za-z_$][\\w$]*)?\\s*)?`, "g"),
  )) {
    const rest = source.slice((m.index ?? 0) + m[0].length);
    const listMatch = rest.match(/^\(([^)]*)\)/) ?? rest.match(/^([A-Za-z_$][\w$]*)\s*=>/);
    if (!listMatch) continue;
    const params = listMatch[1].split(",").map((s) => s.trim());
    const element = m[1] === "reduce" ? params[1] : params[0];
    if (element === undefined) continue;
    if (element.startsWith("{")) addDestructured(element.replace(/^\{|\}$/g, ""));
    else if (/^[A-Za-z_$][\w$]*$/.test(element)) variables.add(element);
  }
  for (const m of source.matchAll(
    new RegExp(`(?<![\\w$.])${p}\\s*\\[[^\\]]*\\]((?:\\s*\\.\\s*[A-Za-z_$][\\w$]*)+)`, "g"),
  )) {
    addPath(m[1].split(".").map((s) => s.trim()).filter(Boolean));
  }
  for (const m of source.matchAll(
    new RegExp(`\\{([^{}]*)\\}\\s*=\\s*(?<![\\w$.])${p}\\s*\\[`, "g"),
  )) {
    addDestructured(m[1]);
  }

  for (const name of variables) addReadsFor(name);
  return paths;
}

// The baseline shape of one object element: the object the body
// expects to find in the array, built from the properties it reads
// on the element with the same leaf rule objectBaseline uses for
// object parameters (a numeric 1 for a leaf whose name reads as a
// number, the text "value" otherwise). Null when the body reads no
// element property the battery can name.
function elementBaseline(
  source: string,
  param: string,
): Record<string, unknown> | null {
  const paths = elementPropertyPaths(source, param);
  if (paths.length === 0) return null;
  const out: Record<string, unknown> = {};
  const setDeep = (props: string[], leaf: unknown): void => {
    let node = out;
    for (let k = 0; k < props.length - 1; k += 1) {
      if (typeof node[props[k]] !== "object" || node[props[k]] === null) node[props[k]] = {};
      node = node[props[k]] as Record<string, unknown>;
    }
    node[props[props.length - 1]] = leaf;
  };
  for (const props of paths) {
    setDeep(props, LEAF_NUMERIC.test(props[props.length - 1]) ? 1 : "value");
  }
  return out;
}

function cloneShape(shape: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(shape)) {
    const leaf = shape[key];
    out[key] = leaf !== null && typeof leaf === "object"
      ? cloneShape(leaf as Record<string, unknown>)
      : leaf;
  }
  return out;
}

// One element built from the baseline shape. Every case gets its
// own copy, so no two cases share an object, and a numeric id leaf
// takes the element's position, as the fixed shapes always did
// ({ id: 1 } and { id: 2 } in the baseline, { id: 3 }, { id: 1 } and
// { id: 2 } out of order).
function shapedElement(
  shape: Record<string, unknown>,
  position: number,
): Record<string, unknown> {
  const copy = cloneShape(shape);
  if (typeof copy.id === "number") copy.id = position + 1;
  return copy;
}

// The shaped element with its first numeric leaf (in first-read
// order) set negative: the probe that varies one of an element's
// numeric fields into the range the baseline never reaches. Null
// when the shape has no numeric leaf to vary.
function negativeElement(
  shape: Record<string, unknown>,
): Record<string, unknown> | null {
  const copy = cloneShape(shape);
  const negateFirst = (node: Record<string, unknown>): boolean => {
    for (const key of Object.keys(node)) {
      const leaf = node[key];
      if (typeof leaf === "number") {
        node[key] = -leaf;
        return true;
      }
      if (leaf !== null && typeof leaf === "object" &&
          negateFirst(leaf as Record<string, unknown>)) {
        return true;
      }
    }
    return false;
  };
  return negateFirst(copy) ? copy : null;
}

// The shaped element with the first property the body reads
// removed: the probe for a field the body assumes is always there.
// Null when the shape names no property to remove.
function fieldlessElement(
  shape: Record<string, unknown>,
): Record<string, unknown> | null {
  const keys = Object.keys(shape);
  if (keys.length === 0) return null;
  const copy = cloneShape(shape);
  delete copy[keys[0]];
  return copy;
}

function numberBaseline(param: string): number {
  const lower = param.toLowerCase();
  if (/year/.test(lower)) return 2024;
  if (/month/.test(lower)) return 6;
  if (/^(day|date)$/.test(lower)) return 15;
  if (/hour/.test(lower)) return 10;
  if (/minute/.test(lower)) return 30;
  if (/second/.test(lower)) return 45;
  if (/page/.test(lower)) return 1;
  if (/(perpage|limit|size)/.test(lower)) return 2;
  if (/index/.test(lower)) return 0;
  return 10;
}

function baselineFor(descriptor: ParamDescriptor, source: string): unknown {
  switch (descriptor.role) {
    case "date": return DATE_BASELINE_MS;
    case "string":
      switch (descriptor.flavour) {
        case "email": return "person@example.com";
        case "url": return "https://example.com/path";
        case "file": return "notes.txt";
        case "colour": return "#ff0000";
        case "person-name": return "Ada Lovelace";
        default: return "hello world";
      }
    case "array":
      if (descriptor.elementKind === "number") return [1, 2, 3];
      if (descriptor.elementKind === "object") {
        return descriptor.elementShape
          ? [shapedElement(descriptor.elementShape, 0),
             shapedElement(descriptor.elementShape, 1)]
          : [{ id: 1 }, { id: 2 }];
      }
      return ["apple", "banana", "cherry"];
    case "object": return objectBaseline(source, descriptor.name);
    case "number": return numberBaseline(descriptor.name);
    case "boolean": return true;
    default: return 1;
  }
}

function describeParams(source: string): ParamDescriptor[] {
  const docLower = source.toLowerCase();
  const params = parseParams(source);
  const descriptors: ParamDescriptor[] = params.map((name) => {
    const role = inferRole(source, docLower, name, params);
    const elementKind = role === "array" ? inferElementKind(source, docLower, name) : null;
    return {
      name,
      role,
      elementKind,
      flavour: role === "string" ? inferFlavour(source, name) : null,
      elementShape: elementKind === "object" ? elementBaseline(source, name) : null,
      baseline: 0,
    };
  });
  for (const descriptor of descriptors) {
    descriptor.baseline = baselineFor(descriptor, source);
  }
  // A scalar searched for in a list starts from that list's first
  // element, so the baseline call is an ordinary one.
  for (const descriptor of descriptors) {
    if (descriptor.role === "scalar") {
      const list = descriptors.find((d) => d.role === "array");
      descriptor.baseline = list && Array.isArray(list.baseline) && list.baseline.length > 0
        ? list.baseline[0]
        : 1;
    }
  }
  return descriptors;
}

// ---------------------------------------------------------------------------
// The standard battery: one value per probe kind per parameter role.
// A null return means the kind is not meaningful for that role and the
// probe is skipped for that parameter.
// ---------------------------------------------------------------------------

const SKIP = Symbol("probe-not-meaningful");

function hugeObject(): Record<string, number> {
  const out: Record<string, number> = {};
  for (let k = 0; k < 256; k += 1) out[`k${k}`] = k;
  return out;
}

function unicodeVersionOf(value: unknown): unknown {
  if (typeof value === "string") return UNICODE_TEXT;
  if (Array.isArray(value)) return value.map(unicodeVersionOf);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    let changed = false;
    for (const key of Object.keys(record)) {
      const next = unicodeVersionOf(record[key]);
      if (next !== record[key]) changed = true;
      out[key] = next;
    }
    return changed ? out : null;
  }
  return null;
}

function standardValue(kind: string, descriptor: ParamDescriptor): unknown {
  const { role, elementKind, baseline, elementShape } = descriptor;
  if (kind === "null") return null; // null is a real probe value
  switch (role) {
    case "array": {
      const numeric = elementKind === "number";
      const objects = elementKind === "object";
      switch (kind) {
        case "empty": return [];
        case "huge":
          if (numeric) return Array.from({ length: 256 }, (_, i) => i + 1);
          if (objects) {
            return elementShape
              ? Array.from({ length: 256 }, (_, i) => shapedElement(elementShape, i))
              : Array.from({ length: 256 }, (_, i) => ({ id: i + 1 }));
          }
          return Array.from({ length: 256 }, (_, i) => `item${i + 1}`);
        case "unicode":
          if (objects) return SKIP;
          return ["é", "😀", "b"];
        case "negative": {
          if (numeric) return [-1, -5, -3];
          if (objects && elementShape) {
            const negative = negativeElement(elementShape);
            return negative ? [negative] : SKIP;
          }
          return SKIP;
        }
        case "out-of-order":
          if (numeric) return [3, 1, 2];
          if (objects) {
            return elementShape
              ? [shapedElement(elementShape, 2),
                 shapedElement(elementShape, 0),
                 shapedElement(elementShape, 1)]
              : [{ id: 3 }, { id: 1 }, { id: 2 }];
          }
          return ["banana", "Cherry", "apple"];
        case "boundary":
          if (objects) {
            return elementShape ? [shapedElement(elementShape, 0)] : [{ id: 1 }];
          }
          return numeric ? [42] : ["only"];
        case "missing-field": {
          if (!objects || !elementShape) return SKIP;
          const fieldless = fieldlessElement(elementShape);
          return fieldless ? [fieldless] : SKIP;
        }
        default: return SKIP;
      }
    }
    case "string":
      switch (kind) {
        case "empty": return "";
        case "huge": return HUGE_TEXT;
        case "unicode": return UNICODE_TEXT;
        case "boundary": return "a";
        default: return SKIP;
      }
    case "number":
      switch (kind) {
        case "huge": return 1e308;
        case "negative": return -7;
        case "boundary": return 0;
        default: return SKIP;
      }
    case "date":
      switch (kind) {
        case "huge": return 253402300799999; // 9999-12-31 as a timestamp
        case "negative": return -86400000; // one day before the epoch
        case "boundary": return 0; // the epoch itself
        default: return SKIP;
      }
    case "object":
      switch (kind) {
        case "empty": return {};
        case "huge": return hugeObject();
        case "unicode": return unicodeVersionOf(baseline) ?? SKIP;
        case "boundary": {
          const single = { id: 1 };
          return argsToJson([single]) === argsToJson([baseline]) ? SKIP : single;
        }
        default: return SKIP;
      }
    case "scalar":
    case "unknown":
      return kind === "boundary" ? 0 : SKIP;
    default:
      return SKIP;
  }
}

// ---------------------------------------------------------------------------
// Targeted cases: one builder per input class the extractor can emit.
// A builder receives the parameter context and returns a full args
// list, or null when its shape does not fit this function (the
// fallback builder then supplies the case instead, so no assumption
// is ever left without an input).
// ---------------------------------------------------------------------------

function makeContext(descriptors: ParamDescriptor[]): BatteryContext {
  const baselineArgs = descriptors.map((d) => d.baseline);
  return {
    descriptors,
    baselineArgs,
    with(index, value) {
      if (index === undefined || index === null || index < 0) return null;
      const args = [...baselineArgs];
      args[index] = value;
      return args;
    },
    withMany(pairs) {
      const args = [...baselineArgs];
      for (const [index, value] of pairs) {
        if (index === undefined || index === null || index < 0) return null;
        args[index] = value;
      }
      return args;
    },
    indexWhere(predicate) {
      const index = descriptors.findIndex(predicate);
      return index === -1 ? null : index;
    },
    roleIndex(role) {
      return this.indexWhere((d) => d.role === role);
    },
    byName(pattern) {
      return this.indexWhere((d) => pattern.test(d.name));
    },
    primary(entry, roles) {
      // The parameter the construct names, else the first parameter
      // with one of the preferred roles, else the first parameter.
      // String() is load bearing here, not tidiness: builders with
      // no construct of their own pass an entry without one, and the
      // name loop then tests against the string "undefined", which
      // is what RegExp.test's own coercion did with the missing
      // value before the strict typing. A parameter literally named
      // undefined is selected by that test, and the generated
      // battery depends on it.
      for (const descriptor of descriptors) {
        if (new RegExp(`\\b${escapeRegExp(descriptor.name)}\\b`).test(String(entry.construct))) {
          return descriptors.indexOf(descriptor);
        }
      }
      for (const role of roles) {
        const index = this.roleIndex(role);
        if (index !== null) return index;
      }
      return descriptors.length > 0 ? 0 : null;
    },
  };
}

const TARGETED: Record<string, TargetedBuilder> = {
  "date-to-string": (ctx) => {
    const i = ctx.roleIndex("object") ?? ctx.primary({}, []);
    return ctx.with(i, { stamp: DATE_BASELINE_MS, label: "value" });
  },
  "undefined-keys-dropped": (ctx) =>
    ctx.with(ctx.roleIndex("object") ?? 0, { present: 1, missing: undefined }),
  "nan-infinity-to-null": (ctx) =>
    ctx.with(ctx.roleIndex("object") ?? 0, { ratio: NaN, limit: Infinity }),
  "map-radix": (ctx) => ctx.with(ctx.roleIndex("array") ?? 0, ["10", "9", "80"]),
  "parseint-truncation": (ctx) => {
    // A lone string parameter is fed the fraction string itself; a
    // list parameter (the map shape's sibling entry) is fed fraction
    // strings inside the list.
    const stringIndex = ctx.roleIndex("string");
    if (stringIndex !== null) return ctx.with(stringIndex, "1.5");
    const arrayIndex = ctx.roleIndex("array");
    if (arrayIndex !== null) return ctx.with(arrayIndex, ["1.5", "2.5"]);
    return ctx.with(ctx.primary({}, []), "1.5");
  },
  "type-coercion": (ctx) => ctx.with(ctx.roleIndex("array") ?? 0, [1, "1", 2]),
  "integer-key-reordering": (ctx) => ctx.with(ctx.roleIndex("array") ?? 0, [3, 1, 2]),
  "return-type-coerced-to-string": (ctx) =>
    ctx.with(ctx.roleIndex("array") ?? 0, [2, 2, 1]),
  "tie-broken-by-key-order": (ctx) =>
    ctx.with(ctx.roleIndex("array") ?? 0, [2, 1, 1, 2]),
  "case-sensitive-sort": (ctx) =>
    ctx.with(ctx.roleIndex("array") ?? 0, ["banana", "Cherry", "apple"]),
  "lexicographic-sort": (ctx) =>
    ctx.with(ctx.roleIndex("array") ?? 0, [10, 9, 80, 4]),
  "mutates-input": (ctx, entry) =>
    ctx.with(ctx.primary(entry, ["array"]), [3, 1, 2]),
  "century-rule": (ctx) => ctx.with(ctx.primary({}, ["number"]), 1900),
  "month-end-overflow": (ctx) =>
    ctx.with(ctx.primary({}, ["date", "number"]), DATE_MONTH_END_MS),
  "dst-24h-assumption": (ctx) => {
    const dates = ctx.descriptors
      .map((d, i) => (d.role === "date" ? i : -1)).filter((i) => i >= 0);
    if (dates.length >= 2) {
      return ctx.withMany([
        [dates[0], DATE_BASELINE_MS],
        [dates[1], DATE_BASELINE_MS + 23 * HOUR_MS],
      ]);
    }
    if (dates.length === 1 && ctx.descriptors.length > 1) {
      const other = ctx.descriptors.findIndex((_, i) => i !== dates[0]);
      return ctx.withMany([
        [dates[0], DATE_BASELINE_MS],
        [other, DATE_BASELINE_MS + 23 * HOUR_MS],
      ]);
    }
    return ctx.with(dates[0] ?? 0, DATE_BASELINE_MS);
  },
  "floating-point-halfway": (ctx) => ctx.with(ctx.primary({}, ["number"]), 1.005),
  "unrounded-float-total": (ctx) => {
    const i = ctx.roleIndex("array") ?? 0;
    const descriptor = ctx.descriptors[i];
    if (descriptor && descriptor.elementKind === "object") {
      return ctx.with(i, [{ price: 0.1 }, { price: 0.2 }]);
    }
    return ctx.with(i, [0.1, 0.2, 0.3]);
  },
  "missing-address": (ctx) => ctx.with(ctx.primary({}, ["object"]), {}),
  "empty-array": (ctx) => ctx.with(ctx.roleIndex("array") ?? 0, []),
  "sum-overflow": (ctx) => ctx.with(ctx.roleIndex("array") ?? 0, [1e308, 1e308]),
  "zero-divisor": (ctx, entry) => ctx.with(ctx.primary(entry, ["number"]), 0),
  "zero-total": (ctx, entry) => ctx.with(ctx.primary(entry, ["number"]), 0),
  "empty-text": (ctx) => ctx.with(ctx.primary({}, ["string"]), ""),
  "repeated-spaces": (ctx) => {
    const i = ctx.primary({}, ["string"]);
    const d = ctx.descriptors[i as number];
    return ctx.with(i, d && d.flavour === "person-name" ? "Ada  Lovelace" : "one  two three");
  },
  "leading-trailing-spaces": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), " hello world "),
  "non-space-whitespace": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "one\ttwo\nthree"),
  "missing-second-part": (ctx) => {
    const i = ctx.primary({}, ["string"]);
    const d = ctx.descriptors[i as number];
    return ctx.with(i, d && d.flavour === "person-name" ? "Ada" : "single");
  },
  "repeated-space-empty-part": (ctx) => {
    const i = ctx.primary({}, ["string"]);
    const d = ctx.descriptors[i as number];
    return ctx.with(i, d && d.flavour === "person-name" ? "Ada  Lovelace" : "one  two");
  },
  "surrogate-pair-reversal": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "ab😀cd"),
  "quoted-comma-field": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), '"Smith, John",42,extra'),
  "equals-in-value-truncated": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "token=abc=def"),
  "value-not-percent-decoded": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "name=Jane%20Doe"),
  "multiple-dots": (ctx) => ctx.with(ctx.primary({}, ["string"]), "archive.tar.gz"),
  "no-dot": (ctx) => ctx.with(ctx.primary({}, ["string"]), "README"),
  "dotfile": (ctx) => ctx.with(ctx.primary({}, ["string"]), ".gitignore"),
  "protocol-assumed": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "example.com/path"),
  "port-not-stripped": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "https://example.com:8080/x"),
  "substring-not-whole-word": (ctx) => {
    const strings = ctx.descriptors
      .map((d, i) => (d.role === "string" || d.role === "scalar" ? i : -1))
      .filter((i) => i >= 0);
    if (strings.length === 0) return null;
    const text = strings[0];
    const word = strings.length > 1 ? strings[1] : null;
    return word === null
      ? ctx.with(text, "concatenate cat cats")
      : ctx.withMany([[text, "concatenate cat cats"], [word, "cat"]]);
  },
  "case-sensitive-count": (ctx) => {
    const strings = ctx.descriptors
      .map((d, i) => (d.role === "string" || d.role === "scalar" ? i : -1))
      .filter((i) => i >= 0);
    if (strings.length === 0) return null;
    const text = strings[0];
    const word = strings.length > 1 ? strings[1] : null;
    return word === null
      ? ctx.with(text, "Cat cat CAT")
      : ctx.withMany([[text, "Cat cat CAT"], [word, "cat"]]);
  },
  "nan-lookup": (ctx) => {
    const list = ctx.roleIndex("array") ?? 0;
    const target = ctx.indexWhere((d, i) => i !== list);
    return target === null
      ? ctx.with(list, [NaN, 1, 2])
      : ctx.withMany([[list, [NaN, 1, 2]], [target, NaN]]);
  },
  "zero-indexed-month": (ctx) =>
    ctx.with(ctx.primary({}, ["date"]), DATE_BASELINE_MS),
  "year-not-padded": (ctx) => ctx.with(ctx.primary({}, ["date"]), DATE_YEAR_999_MS),
  "birthday-boundary": (ctx) => {
    const dates = ctx.descriptors
      .map((d, i) => (d.role === "date" ? i : -1)).filter((i) => i >= 0);
    const birth = ctx.byName(/birth|dob/) ?? dates[0] ?? 0;
    const today = ctx.byName(/today|current/) ??
      dates.find((i) => i !== birth) ??
      (ctx.descriptors.length > 1 ? ctx.descriptors.findIndex((_, i) => i !== birth) : null);
    if (today === null || today === undefined || today < 0) {
      return ctx.with(birth, DATE_BIRTH_MS);
    }
    return ctx.withMany([[birth, DATE_BIRTH_MS], [today, DATE_BASELINE_MS]]);
  },
  "unsorted-input": (ctx) => ctx.with(ctx.roleIndex("array") ?? 0, [3, 1, 2]),
  "even-length": (ctx) => {
    const i = ctx.roleIndex("array") ?? 0;
    const d = ctx.descriptors[i as number];
    return ctx.with(i, d && d.elementKind === "string"
      ? ["a", "b", "c", "d"]
      : [1, 2, 3, 4]);
  },
  "surrogate-pair-split": (ctx) => {
    const text = ctx.primary({}, ["string"]);
    const limit = ctx.indexWhere((d, i) => i !== text && d.role === "number");
    return limit === null
      ? ctx.with(text, "ab😀cd")
      : ctx.withMany([[text, "ab😀cd"], [limit, 3]]);
  },
  "leading-hash-assumed": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "ff0000"),
  "shorthand-not-expanded": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "#fff"),
  "negative-modulo": (ctx) => ctx.with(ctx.primary({}, ["number"]), -3),
  "midnight-noon-zero-hour": (ctx) => {
    const i = ctx.byName(/hour/) ?? ctx.primary({}, ["number"]);
    return ctx.with(i, 0);
  },
  "minutes-not-padded": (ctx) => {
    const minutes = ctx.byName(/minute/) ??
      ctx.indexWhere((d, i) => d.role === "number" && i !== (ctx.byName(/hour/) ?? -1));
    return ctx.with(minutes ?? ctx.primary({}, ["number"]), 5);
  },
  "hours-wrap-at-24": (ctx) => {
    const i = ctx.primary({}, ["number"]);
    const d = ctx.descriptors[i as number];
    return ctx.with(i, d && /hour/.test(d.name) ? 25 : 90000);
  },
  "falsy-values-removed": (ctx) =>
    ctx.with(ctx.roleIndex("array") ?? 0, [0, false, "", null, undefined, 1]),
  "falsy-stored-value": (ctx) => {
    const store = ctx.roleIndex("object") ?? 0;
    const key = ctx.byName(/key/) ?? ctx.roleIndex("string");
    const pairs: Array<[number | null | undefined, unknown]> = [[store, { a: 0 }]];
    if (key !== null && key !== store) pairs.push([key, "a"]);
    return ctx.withMany(pairs);
  },
  "loose-equality-coercion": (ctx) => {
    if (ctx.descriptors.length >= 2) return ctx.withMany([[0, "1"], [1, 1]]);
    return ctx.with(0, "1");
  },
  "assumes-sorted-input": (ctx) => {
    const list = ctx.roleIndex("array") ?? 0;
    const target = ctx.indexWhere((d, i) => i !== list);
    return target === null
      ? ctx.with(list, [3, 1, 2])
      : ctx.withMany([[list, [3, 1, 2]], [target, 2]]);
  },
  "shallow-nested-replacement": (ctx) => {
    const objects = ctx.descriptors
      .map((d, i) => (d.role === "object" ? i : -1)).filter((i) => i >= 0);
    if (objects.length >= 2) {
      return ctx.withMany([
        [objects[0], { ui: { theme: "dark", lang: "en" } }],
        [objects[1], { ui: { theme: "light" } }],
      ]);
    }
    return ctx.with(objects[0] ?? 0, { ui: { theme: "light" } });
  },
  "whole-object-key-not-id": (ctx) =>
    ctx.with(ctx.roleIndex("array") ?? 0, [
      { id: 1, name: "a" },
      { id: 1, name: "b" },
    ]),
  "flat-depth-one": (ctx) =>
    ctx.with(ctx.roleIndex("array") ?? 0, [[1, [2, [3]]]]),
  "unequal-length": (ctx) => {
    const arrays = ctx.descriptors
      .map((d, i) => (d.role === "array" ? i : -1)).filter((i) => i >= 0);
    if (arrays.length < 2) return null;
    return ctx.withMany([[arrays[0], [1, 2, 3]], [arrays[1], [10]]]);
  },
  "page-off-by-one": (ctx) => {
    const page = ctx.byName(/page/) ?? ctx.primary({}, ["number"]);
    const perPage = ctx.byName(/per|limit|size/);
    return perPage === null || perPage === page
      ? ctx.with(page, 1)
      : ctx.withMany([[page, 1], [perPage, 2]]);
  },
  "end-excluded": (ctx) => {
    const numbers = ctx.descriptors
      .map((d, i) => (d.role === "number" ? i : -1)).filter((i) => i >= 0);
    if (numbers.length >= 2) return ctx.withMany([[numbers[0], 3], [numbers[1], 3]]);
    return ctx.with(numbers[0] ?? ctx.primary({}, ["number"]), 3);
  },
  "only-first-space-replaced": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "one two three"),
  "punctuation-not-removed": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "Hello, World!"),
  "case-sensitive-email": (ctx) => {
    const list = ctx.roleIndex("array");
    const mail = ctx.roleIndex("string") ?? ctx.roleIndex("scalar");
    if (list !== null && mail !== null && mail !== list) {
      return ctx.withMany([
        [list, [{ email: "Person@Example.com" }]],
        [mail, "person@example.com"],
      ]);
    }
    return ctx.with(ctx.primary({}, ["string"]), "PERSON@EXAMPLE.COM");
  },
  "over-permissive-check": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "a@@example.com"),
  "rest-of-word-not-lowercased": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "hELLO wORLD"),
  "negative-value": (ctx) => ctx.with(ctx.primary({}, ["number"]), -5),
  "above-range-value": (ctx) => ctx.with(ctx.primary({}, ["number"]), 150),
  "small-and-negative-inputs": (ctx) =>
    ctx.with(ctx.primary({}, ["number"]), 1),
  "no-normalisation": (ctx) =>
    ctx.with(ctx.primary({}, ["string"]), "Racecar"),
};

// The input classes with a dedicated builder above, sorted. Every
// literal input class in the extractor has one; the test suite checks
// the two lists against each other, so a new extractor class without
// a battery builder fails the build rather than slipping through.
export function coveredInputClasses(): string[] {
  return Object.keys(TARGETED).sort();
}

// Fallback for any class without a fitting dedicated builder: read
// the entry's own breaking-input description for the shape of value
// it asks for and supply that shape for the primary parameter.
function fallbackArgs(ctx: BatteryContext, entry: Assumption): unknown[] {
  if (ctx.descriptors.length === 0) return [];
  const i = ctx.primary(entry, ["array", "string", "number", "object", "date"]);
  // primary cannot return null here: the descriptors are non-empty
  // (checked above), and its last resort is index 0.
  const descriptor = ctx.descriptors[i as number];
  const text = entry.breakingInput.toLowerCase();
  let value: unknown;
  if (/empty/.test(text)) value = standardValue("empty", descriptor);
  else if (/missing|absent|no .* on file/.test(text)) {
    value = descriptor.role === "object" ? {} : null;
  } else if (/negative/.test(text)) value = standardValue("negative", descriptor) ?? -1;
  else if (/zero|\b0\b/.test(text)) value = 0;
  else if (/emoji|unicode|outside the basic/.test(text)) {
    value = descriptor.role === "array" ? ["é", "😀"] : UNICODE_TEXT;
  } else if (/large|huge|overflow|largest/.test(text)) {
    value = standardValue("huge", descriptor) ?? 1e308;
  } else if (/order|unsorted|out of/.test(text)) {
    value = standardValue("out-of-order", descriptor) ?? [3, 1, 2];
  } else if (descriptor.role === "object") value = {};
  else value = null;
  if (value === SKIP) value = standardValue("boundary", descriptor);
  if (value === SKIP) value = null;
  return ctx.with(i, value) ?? [...ctx.baselineArgs];
}

// ---------------------------------------------------------------------------
// Public surface.
// ---------------------------------------------------------------------------

// Build the battery for one function.
//
// options:
//   extraction   an extractor result to consume instead of running
//                the extractor here (same shape either way)
//   cap          maximum number of cases (default BATTERY_CAP)
//   customInputs a list of argument lists supplied by the user; each
//                becomes one case, ordered after the targeted cases
//                and before the standard battery — unless an earlier
//                case already runs that exact call (see below)
//
// Returns the battery object described at the top of this file. For a
// function the extractor turns away, the battery is empty and carries
// the extractor's plain-language reason — never a guessed list.
export function generateBattery(source: string, options: GenerateOptions = {}): Battery {
  const cap = options.cap ?? BATTERY_CAP;
  if (!Number.isInteger(cap) || cap < 1) {
    throw new TypeError("cap must be a positive whole number");
  }
  const customInputs = options.customInputs ?? [];
  if (!Array.isArray(customInputs) || customInputs.some((input) => !Array.isArray(input))) {
    throw new TypeError("customInputs must be a list of argument lists");
  }
  const extraction = options.extraction ?? extractAssumptions(source);
  if (!extraction.testable) {
    return {
      functionName: extraction.functionName ?? null,
      testable: false,
      status: extraction.status,
      rejectionCode: extraction.rejectionCode ?? null,
      rejectionReason: extraction.rejectionReason ?? null,
      cap,
      total: 0,
      generated: 0,
      truncated: false,
      counts: { targeted: 0, standard: 0, custom: 0 },
      cases: [],
      baselineArgs: [],
    };
  }

  const functionName = extraction.functionName;
  const descriptors = describeParams(source);
  const ctx = makeContext(descriptors);

  const targeted: BatteryCase[] = [];
  for (const entry of extraction.assumptions) {
    const builder = TARGETED[entry.inputClass];
    let args = builder ? builder(ctx, entry) : null;
    if (!args) args = fallbackArgs(ctx, entry);
    targeted.push({
      id: entry.id,
      assumption: entry.assumption,
      args,
      kind: "targeted",
      inputClass: entry.inputClass,
    });
  }

  // No call runs twice in one battery, whichever kind of case
  // supplies it first: the count the wall reports is a count of
  // distinct calls, so a user input whose args an earlier case
  // already runs adds no case. A targeted case keeps its place
  // over a repeating user input — it carries the assumption the
  // input was designed to break, where the user case would only
  // repeat the call under a plainer label — and a repeated user
  // input keeps only its first case.
  const seenArgs = new Set(
    targeted.map((testCase) => argsToJson(testCase.args)),
  );
  const custom: BatteryCase[] = [];
  for (const input of customInputs) {
    const args = [...input];
    const signature = argsToJson(args);
    if (seenArgs.has(signature)) continue;
    seenArgs.add(signature);
    custom.push({
      id: `${functionName}:custom:${custom.length + 1}`,
      assumption: "User-supplied input",
      args,
      kind: "custom",
    });
  }

  // The standard battery, skipping any case whose args an earlier
  // case already supplies under a different id: the earlier case
  // already runs that exact call.
  const standard: BatteryCase[] = [];
  descriptors.forEach((descriptor, paramIndex) => {
    for (const kind of STANDARD_KINDS) {
      const value = standardValue(kind, descriptor);
      if (value === SKIP) continue;
      const args = [...ctx.baselineArgs];
      args[paramIndex] = value;
      const signature = argsToJson(args);
      if (seenArgs.has(signature)) continue;
      seenArgs.add(signature);
      standard.push({
        id: `${functionName}:standard:${descriptor.name}:${kind}`,
        assumption:
          `Standard battery: a ${kind} value for ${descriptor.name}, ` +
          `assumes the function handles it`,
        args,
        kind: "standard",
        probe: kind,
        param: descriptor.name,
      });
    }
  });

  const ordered = [...targeted, ...custom, ...standard];
  const cases = ordered.slice(0, cap);
  const counts = { targeted: 0, standard: 0, custom: 0 };
  for (const testCase of cases) counts[testCase.kind] += 1;
  return {
    functionName,
    testable: true,
    status: "battery built",
    rejectionCode: null,
    rejectionReason: null,
    cap,
    total: cases.length,
    generated: ordered.length,
    truncated: ordered.length > cases.length,
    counts,
    cases,
    // The all-baseline call's arguments: every parameter at its
    // baseline. The battery's cases are all built around this call
    // (each varies one parameter from it), so it is the battery's
    // own definition of an ordinary valid call for the function.
    // The scan runs it as a soundness check before trusting any
    // verdict from the battery (see baselineCallDetail in
    // src/scan/scan.js).
    baselineArgs: ctx.baselineArgs,
  };
}

// The battery's size, in words, so the cap and the count are visible
// wherever a proof is presented.
export function batteryLine(battery: Battery): string {
  if (!battery.testable) {
    return `Input battery: no inputs (${battery.rejectionReason})`;
  }
  const base = `Input battery: ${battery.total} inputs, cap ${battery.cap}`;
  return battery.truncated
    ? `${base}, ${battery.generated - battery.total} held back by the cap`
    : base;
}

// Generate the battery and execute every case through the sandbox
// runner. The result is the runner's own result shape, ready for the
// proof wall (src/wall/render.js) unchanged.
export async function runBattery(
  source: string,
  options: GenerateOptions = {},
): Promise<{ battery: Battery; result: FunctionResult }> {
  const battery = generateBattery(source, options);
  const result = await runCases(source, battery.cases, options.runner ?? {});
  return { battery, result };
}
