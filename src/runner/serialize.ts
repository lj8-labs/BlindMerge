// Value serialisation shared by the sandbox runner and its worker.
//
// Values cross the sandbox boundary only as JSON text with small tagged
// wrappers for the values plain JSON cannot carry (undefined, NaN,
// infinities, bigint, symbols, functions). No host object ever crosses in either direction:
// the worker rebuilds every argument inside its own realm from this text,
// and rebuilds the result text inside its own realm before sending it back.

const TAG = "__blindMergeType";

// A decoded value crossing the boundary, or a value on its way out:
// the serialiser accepts and rebuilds arbitrary JavaScript values, so
// the honest type at this seam is unknown. EncodedValue is the JSON
// shape they travel in: plain JSON data, tagged wrapper objects, and
// lists and records of the same.
export type EncodedValue =
  | string
  | number
  | boolean
  | null
  | EncodedValue[]
  | { [key: string]: EncodedValue };

function setOwn(obj: Record<string, unknown>, key: string, val: unknown): void {
  // Plain assignment would send a "__proto__" key to the prototype
  // instead of holding it as data, and the key would silently vanish.
  Object.defineProperty(obj, key, {
    value: val, enumerable: true, writable: true, configurable: true,
  });
}

export function encodeValue(value: unknown): EncodedValue {
  if (value === undefined) return { [TAG]: "undefined" };
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { [TAG]: "NaN" };
    if (value === Infinity) return { [TAG]: "Infinity" };
    if (value === -Infinity) return { [TAG]: "-Infinity" };
    return value;
  }
  if (typeof value === "bigint") return { [TAG]: "bigint", value: String(value) };
  if (typeof value === "symbol") {
    // A registered symbol (Symbol.for) keeps its identity across the
    // boundary: it travels under its registry key and is looked up in
    // the registry on the other side, not rebuilt as a fresh symbol.
    const registeredKey = Symbol.keyFor(value);
    if (registeredKey !== undefined) return { [TAG]: "symbol-for", value: registeredKey };
    return { [TAG]: "symbol", value: value.description ?? "" };
  }
  if (typeof value === "function") return { [TAG]: "function" };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: { [key: string]: EncodedValue } = {};
    for (const key of Object.keys(record)) setOwn(out, key, encodeValue(record[key]));
    return out;
  }
  return value as EncodedValue;
}

// A function value cannot cross back as a callable the host could run;
// it decodes to this placeholder so rows render it as [function] (via
// formatValue) instead of leaking the tagged wrapper as raw data.
function decodedFunction() {}

export function decodeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record[TAG] === "string") {
      switch (record[TAG]) {
        case "undefined": return undefined;
        case "NaN": return NaN;
        case "Infinity": return Infinity;
        case "-Infinity": return -Infinity;
        case "bigint": return BigInt(record.value as string);
        case "symbol": return Symbol(record.value as string);
        case "symbol-for": return Symbol.for(record.value as string);
        case "function": return decodedFunction;
        default: break;
      }
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record)) setOwn(out, key, decodeValue(record[key]));
    return out;
  }
  return value;
}

export function argsToJson(args: unknown[]): string {
  return JSON.stringify(encodeValue(args));
}

export function resultFromJson(text: string): unknown {
  return decodeValue(JSON.parse(text));
}

// Display form of a decoded value at any depth. Values the tagged
// wrappers stand for (undefined, symbols, functions, bigints) render
// as themselves, never as the raw wrapper object.
function displayValue(value: unknown, seen: Set<object>): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (value === Infinity) return "Infinity";
    if (value === -Infinity) return "-Infinity";
    return String(value);
  }
  if (typeof value === "bigint") return String(value) + "n";
  if (typeof value === "symbol") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "function") return "[function]";
  if (typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return "[" + value.map((item) => displayValue(item, seen)).join(",") + "]";
      }
      const record = value as Record<string, unknown>;
      const parts = Object.keys(record).map(
        (key) => `${JSON.stringify(key)}:${displayValue(record[key], seen)}`,
      );
      return "{" + parts.join(",") + "}";
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

// Short, stable display form of a value for a proof-wall row.
export function formatValue(value: unknown): string {
  try {
    const text: string | undefined = displayValue(value, new Set<object>());
    if (text === undefined) return String(value);
    return text.length > 160 ? text.slice(0, 157) + "..." : text;
  } catch {
    return String(value);
  }
}

export function formatCall(functionName: string, args: unknown[]): string {
  const inner = (args || []).map(formatValue).join(", ");
  return `${functionName}(${inner})`;
}
