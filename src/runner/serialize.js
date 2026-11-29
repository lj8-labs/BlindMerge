// Value serialisation shared by the sandbox runner and its worker.
//
// Values cross the sandbox boundary only as JSON text with small tagged
// wrappers for the values plain JSON cannot carry (undefined, NaN,
// infinities, bigint). No host object ever crosses in either direction:
// the worker rebuilds every argument inside its own realm from this text,
// and rebuilds the result text inside its own realm before sending it back.

const TAG = "__proveItType";

export function encodeValue(value) {
  if (value === undefined) return { [TAG]: "undefined" };
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { [TAG]: "NaN" };
    if (value === Infinity) return { [TAG]: "Infinity" };
    if (value === -Infinity) return { [TAG]: "-Infinity" };
    return value;
  }
  if (typeof value === "bigint") return { [TAG]: "bigint", value: String(value) };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) out[key] = encodeValue(value[key]);
    return out;
  }
  return value;
}

export function decodeValue(value) {
  if (Array.isArray(value)) return value.map(decodeValue);
  if (value !== null && typeof value === "object") {
    if (typeof value[TAG] === "string") {
      switch (value[TAG]) {
        case "undefined": return undefined;
        case "NaN": return NaN;
        case "Infinity": return Infinity;
        case "-Infinity": return -Infinity;
        case "bigint": return BigInt(value.value);
        default: break;
      }
    }
    const out = {};
    for (const key of Object.keys(value)) out[key] = decodeValue(value[key]);
    return out;
  }
  return value;
}

export function argsToJson(args) {
  return JSON.stringify(encodeValue(args));
}

export function resultFromJson(text) {
  return decodeValue(JSON.parse(text));
}

// Short, stable display form of a value for a proof-wall row.
export function formatValue(value) {
  if (value === undefined) return "undefined";
  if (typeof value === "number" && Number.isNaN(value)) return "NaN";
  if (typeof value === "bigint") return String(value) + "n";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "function") return "[function]";
  try {
    const text = JSON.stringify(encodeValue(value));
    if (text === undefined) return String(value);
    return text.length > 160 ? text.slice(0, 157) + "..." : text;
  } catch {
    return String(value);
  }
}

export function formatCall(functionName, args) {
  const inner = (args || []).map(formatValue).join(", ");
  return `${functionName}(${inner})`;
}
