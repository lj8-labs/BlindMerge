// The battery value mapping for Python: how a value from the
// engine's battery becomes a value the Python runner shim
// (src/runner/python-shim.py) can hand to a function, and how a
// value the shim sends back becomes a JavaScript value again.
//
// Values cross as JSON text with tagged wrappers, in the scheme
// src/runner/serialize.ts already defines (same tag key), extended
// with the Python-side types JavaScript has no native spelling
// for. The mapping, both ways:
//
//   JavaScript null        <->  Python None (JSON null)
//   JavaScript undefined    ->  Python None. Python has one null,
//                               so both spellings land in the
//                               same place; nothing maps back to
//                               undefined, a returned None reads
//                               as null.
//   boolean                 <->  bool
//   finite number           <->  int or float, as JSON carries it
//   NaN, Infinity           <->  float nan and inf, via the shared
//                               tags serialize.ts defines
//   bigint                  ->   Python int, exactly (Python ints
//                               are arbitrary precision, so the
//                               tag's decimal text is the value)
//   Date                    ->   Python date when the ISO text is
//                               a plain calendar date, datetime
//                               when it carries a time, via the
//                               "date" tag; a Python date or
//                               datetime returns through the same
//                               tag and decodes to a JavaScript
//                               Date. A date-only value decodes
//                               to the Date at UTC midnight on
//                               that day.
//   array                   <->  list
//   plain object            <->  dict with string keys
//   Python tuple            ->   JavaScript array (the "tuple"
//                               tag); nothing encodes back to a
//                               tuple, battery inputs are lists
//   Python set, frozenset   ->   JavaScript array (the "set" tag,
//                               items sorted by wire text in the
//                               shim, so the same set always
//                               reads the same way)
//   Python dict with
//     non-string keys       ->   a plain object keyed by each
//                               key's display text (the "dict"
//                               tag); two keys with the same
//                               display text collide, which the
//                               wall shows rather than hides
//   Python bytes            ->   a Uint8Array (the "bytes" tag,
//                               base64 on the wire)
//   Python Decimal          ->   a JavaScript number (the
//                               "decimal" tag), with the precision
//                               loss that implies; a Decimal too
//                               large for a double decodes to its
//                               text instead of Infinity
//   Python Fraction         ->   a JavaScript number (the
//                               "fraction" tag, "n/d" on the wire)
//   any other Python
//     object                ->   its repr text (the
//                               "python-object" tag): the wall
//                               shows what Python called it,
//                               never a fabricated structure
//
// Values with no Python equivalent at all (functions, symbols)
// cannot be encoded: encodePythonValue throws PythonValueError,
// and the runner turns that case into a could-not-run row
// instead of sending a stand-in the function would misread.
//
// The stateful caution from the Python benchmark corpus lives
// here too, as a property of the mapping rather than a warning:
// every case's arguments are encoded and decoded fresh, per
// case, so a function that mutates an argument cannot
// contaminate the next case through the wire. What the mapping
// cannot and should not undo is state the function itself
// keeps, a mutable default argument above all: that persists
// across a function's cases exactly as Python defines it, so
// case order is part of a Python battery's meaning and the
// runner preserves the order it is given.

const TAG = "__blindMergeType";

// A value on the wire: plain JSON data, tagged wrapper objects,
// and lists and records of the same. Same shape as serialize.ts's
// EncodedValue, restated here so this module's contract stands
// on its own.
export type PythonEncodedValue =
  | string
  | number
  | boolean
  | null
  | PythonEncodedValue[]
  | { [key: string]: PythonEncodedValue };

// Thrown when a JavaScript value has no Python equivalent. The
// runner catches it per case and records a could-not-run row.
export class PythonValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PythonValueError";
  }
}

function setOwn(obj: Record<string, unknown>, key: string, val: unknown): void {
  // As in serialize.ts: plain assignment would send a "__proto__"
  // key to the prototype instead of holding it as data.
  Object.defineProperty(obj, key, {
    value: val, enumerable: true, writable: true, configurable: true,
  });
}

// Encode one JavaScript value for the shim. Mirrors
// serialize.ts's encodeValue, with the Python differences the
// header records: undefined and null both travel as Python's
// one null (undefined through its tag, which the shim decodes
// to None), Dates travel through the "date" tag, and values
// with no Python equivalent throw instead of degrading to a
// placeholder the function would misread.
export function encodePythonValue(value: unknown): PythonEncodedValue {
  if (value === undefined) return { [TAG]: "undefined" };
  if (value === null) return null;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { [TAG]: "NaN" };
    if (value === Infinity) return { [TAG]: "Infinity" };
    if (value === -Infinity) return { [TAG]: "-Infinity" };
    return value;
  }
  if (typeof value === "bigint") return { [TAG]: "bigint", value: String(value) };
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "symbol" || typeof value === "function") {
    throw new PythonValueError(
      `a ${typeof value} value has no Python equivalent`,
    );
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new PythonValueError("an invalid Date has no Python equivalent");
    }
    return { [TAG]: "date", value: value.toISOString() };
  }
  if (Array.isArray(value)) return value.map(encodePythonValue);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: { [key: string]: PythonEncodedValue } = {};
    for (const key of Object.keys(record)) {
      setOwn(out, key, encodePythonValue(record[key]));
    }
    return out;
  }
  throw new PythonValueError(`a ${typeof value} value has no Python equivalent`);
}

// Decode one value the shim sent back into a JavaScript value,
// per the table in the header. Unknown tags decode as the plain
// record they arrived in, so a shim newer than this mapping
// degrades to visible data rather than a wrong value.
export function decodePythonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodePythonValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record[TAG] === "string") {
      switch (record[TAG]) {
        case "NaN": return NaN;
        case "Infinity": return Infinity;
        case "-Infinity": return -Infinity;
        case "bigint": return BigInt(record.value as string);
        case "tuple": return (record.items as unknown[]).map(decodePythonValue);
        case "set": return (record.items as unknown[]).map(decodePythonValue);
        case "bytes": {
          const bytes = Buffer.from(record.value as string, "base64");
          return new Uint8Array(bytes);
        }
        case "date": {
          const text = record.value as string;
          return new Date(text.includes("T") ? text : `${text}T00:00:00.000Z`);
        }
        case "decimal": {
          const parsed = Number(record.value as string);
          return Number.isFinite(parsed) ? parsed : (record.value as string);
        }
        case "fraction": {
          const [numerator, denominator] = (record.value as string).split("/");
          return Number(numerator) / Number(denominator);
        }
        case "dict": {
          const out: Record<string, unknown> = {};
          for (const [key, item] of record.entries as unknown[][]) {
            setOwn(out, displayKey(decodePythonValue(key)), decodePythonValue(item));
          }
          return out;
        }
        case "python-object": return record.repr as string;
        default: break;
      }
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record)) setOwn(out, key, decodePythonValue(record[key]));
    return out;
  }
  return value;
}

// The display text a decoded non-string dict key is filed
// under, in the decoded object's key space.
function displayKey(key: unknown): string {
  if (typeof key === "string") return key;
  if (key === null) return "None";
  if (typeof key === "boolean") return key ? "True" : "False";
  if (key instanceof Date) return key.toISOString();
  return String(key);
}

// Encode a whole argument list for one case.
export function pythonArgsToJson(args: unknown[]): string {
  return JSON.stringify(encodePythonValue(args));
}

// Decode a shim result payload (JSON text) into a JavaScript
// value.
export function pythonResultFromJson(text: string): unknown {
  return decodePythonValue(JSON.parse(text));
}
