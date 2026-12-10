// Guard suggester for the BlindMerge engine.
//
//   suggestForResult(source, result, options) -> suggestions for the
//     broke assumptions in one runner result (no execution)
//   suggestGuards(source, options)            -> run the battery, then
//     suggest for its result
//   buildGuardedSource(source, suggestions)   -> a guarded copy of the
//     source, built in memory only
//   verifyGuards(source, suggestions, cases)  -> re-run the identical
//     cases against the guarded copy and report, per assumption,
//     whether the re-run flipped it to held
//   runWithGuards(source, options)            -> the whole flow: battery,
//     result, suggestions, guarded re-run, per-assumption verdicts
//
// The suggester reads a proof run (extractor entries, the input
// battery and the sandbox runner) and, for every assumption
// that did not hold, offers at most one guard: a single line of code
// the reader can paste at the top of the function body themselves,
// stating which assumption it guards. An assumption counts as broke
// when any row testing it broke, exactly as the runner counts held.
// Held assumptions get no suggestion, and neither do turned-away
// functions.
//
// A guard here is an early-exit check — `if (<the breaking shape is
// present>) return <a safe value>;` — plus one copy form, for the
// assumption that a call leaves the caller's list untouched. A small
// set of assumptions cannot be guarded this way at all: their fix is
// a change to the computation itself (padding a year, adding one to
// a month number, comparing month and day for a birthday), not an
// early exit. Those classes are listed in NO_GUARD below with their
// reasons, and a broke row for one of them is reported as having no
// suggestion rather than being offered a line that does not address
// it. Every other input class the extractor can emit has a builder
// here; a test reads the extractor's own class list and fails the
// build if a class ever lacks either a builder or a no-guard reason.
//
// Everything is a fixed rule over the source, the extractor's entries
// and the run's rows. There is no model call, no randomness and no
// clock read in this path: the same run always produces the same
// suggestions, in the order the broke assumptions first appear in
// the result.
//
// Nothing here writes anywhere. This module imports no filesystem
// API, opens no files and never modifies the supplied source: the
// guarded source used for verification is a new string held in
// memory, the original is returned untouched, and applying a guard
// to real code is always the reader's own edit.
//
// Verification is deliberately strict. Re-running uses the identical
// cases — the very list that produced the original result, passed
// through unchanged — and each suggestion's verdict comes from a
// re-run of a copy carrying only that suggestion, so one guard can
// never do another guard's work and mask it: an assumption flips to
// held only when every row testing it held on that isolated re-run.
// (The combined copy, carrying every suggestion at once, is still
// built and run, and its per-assumption outcome is reported
// alongside as supplementary data — it never decides a verdict.)
// A guard that does not change the outcome, a guarded copy the
// purity screen turns away, and a function whose expression body
// has nowhere to put a guard line all leave the assumption broke,
// reported as such. Guard lines use only constructs the purity
// screen allows (pure Math members, Number, Object, Array and
// string/array methods — never a screened global), so a guarded
// copy of a testable function stays testable.
import { extractAssumptions } from "../extractor/extract.js";
import { runBattery } from "../battery/generate.js";
import { runCases } from "../runner/sandbox.js";
import { argsToJson } from "../runner/serialize.js";
// ---------------------------------------------------------------------------
// Source reading: parameters, roles, doc comment, contract values.
// (The same light source reading the battery does, kept local so this
// module depends only on the other modules' public surfaces.)
// ---------------------------------------------------------------------------
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function parseParams(source) {
    const text = source.trim();
    const definition = text.match(/function\s+[A-Za-z_$][\w$]*\s*\(|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:function\s*(?:[A-Za-z_$][\w$]*)?\s*)?\(|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*=>|^(?:async\s+)?(?:function\s*(?:[A-Za-z_$][\w$]*)?\s*)?\(|^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/);
    if (!definition)
        return [];
    const defText = definition[0];
    const single = defText.match(/([A-Za-z_$][\w$]*)\s*=>$/);
    if (single && !defText.includes("(")) {
        const afterEquals = defText.slice(defText.indexOf("=") + 1).trim()
            .replace(/^async\s+/, "");
        const param = afterEquals.match(/^([A-Za-z_$][\w$]*)\s*=>$/);
        return param ? [param[1]] : [single[1]];
    }
    const open = text.indexOf("(", definition.index);
    if (open === -1)
        return [];
    let depth = 0;
    let close = -1;
    for (let k = open; k < text.length; k += 1) {
        if (text[k] === "(")
            depth += 1;
        else if (text[k] === ")") {
            depth -= 1;
            if (depth === 0) {
                close = k;
                break;
            }
        }
    }
    if (close === -1)
        return [];
    const parts = [];
    let inner = 0;
    let current = "";
    for (const ch of text.slice(open + 1, close)) {
        if ("([{".includes(ch))
            inner += 1;
        if (")]}".includes(ch))
            inner -= 1;
        if (ch === "," && inner === 0) {
            parts.push(current);
            current = "";
        }
        else
            current += ch;
    }
    if (current.trim() !== "")
        parts.push(current);
    return parts
        .map((part) => {
        const m = part.trim().match(/^(?:\.\.\.)?([A-Za-z_$][\w$]*)/);
        return m ? m[1] : null;
    })
        .filter((name) => name !== null);
}
// The doc comment at the head of the source: the block comment or run
// of line comments before the function itself.
function docOf(source) {
    const text = source.trimStart();
    if (text.startsWith("/*")) {
        const end = text.indexOf("*/");
        if (end !== -1)
            return text.slice(0, end + 2);
    }
    const lines = [];
    for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("//"))
            lines.push(trimmed.replace(/^\/\/\s?/, ""));
        else
            break;
    }
    return lines.join("\n");
}
// The fallback value the contract itself states, if it states one:
// the value a guard should hand back for the shape it intercepts.
// Read in a fixed order; null when the doc states none.
function docFallback(docLower) {
    if (/returns?\s+0\b/.test(docLower))
        return "0";
    if (/returns?\s+false\b/.test(docLower))
        return "false";
    if (/returns?\s+true\b/.test(docLower))
        return "true";
    if (/returns?\s+null\b/.test(docLower))
        return "null";
    if (/returns?\s+undefined\b/.test(docLower) || /or undefined\b/.test(docLower))
        return "undefined";
    if (/empty string/.test(docLower) && /return/.test(docLower))
        return '""';
    if (/returns?\s+an empty (?:list|array)\b/.test(docLower))
        return "[]";
    return null;
}
// A numeric range stated in the doc, such as "range 0 to 100".
function docRange(docLower) {
    const m = docLower.match(/(\d+(?:\.\d+)?)\s*(?:to|-|–)\s*(\d+(?:\.\d+)?)/);
    return m ? { low: m[1], high: m[2] } : null;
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
function callsMethod(source, param, methods) {
    const p = escapeRegExp(param);
    return methods.some((method) => new RegExp(`(?<![\\w$.])${p}\\s*\\.\\s*${method}\\s*\\(`).test(source));
}
// What kind of value a parameter is fed, read the way the battery
// reads it: from how the body uses it, then from its name.
function inferRole(source, docLower, param) {
    const p = escapeRegExp(param);
    const lower = param.toLowerCase();
    if (callsMethod(source, param, DATE_METHODS))
        return "date";
    if (/(date|dob|birth|today|deadline)/.test(lower))
        return "date";
    if (callsMethod(source, param, STRING_METHODS))
        return "string";
    if (callsMethod(source, param, ARRAY_METHODS))
        return "array";
    if (new RegExp(`(?<![\\w$.])${p}\\s*\\.\\s*[A-Za-z_$]`).test(source)) {
        const props = [...source.matchAll(new RegExp(`(?<![\\w$.])${p}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, "g"))].map((m) => m[1]);
        if (props.some((prop) => !KNOWN_METHODS.has(prop)))
            return "object";
        if (props.includes("length")) {
            return /text|word|string|name|sentence/.test(docLower) ? "string" : "array";
        }
    }
    if (new RegExp(`(?<![\\w$.])${p}\\s*(?:%|\\*|/|\\+|-|<|>|<=|>=)`).test(source) ||
        new RegExp(`(?:%|\\*|/|\\+|-|<|>|<=|>=)\\s*${p}\\b`).test(source) ||
        new RegExp(`Math\\s*\\.\\s*\\w+\\s*\\([^)]*\\b${p}\\b`).test(source)) {
        return "number";
    }
    if (/(text|string|str|word|sentence|name|email|mail|url|link|href|file|path|hex|colou?r|code|title|label|message)/.test(lower))
        return "string";
    if (/(list|array|arr|items|values|numbers|strings|names|users|records|entries|rows|elements)/.test(lower))
        return "array";
    if (/(user|record|config|options|obj|object|data|item|entry|order|customer|person|account)/.test(lower))
        return "object";
    if (/(^n$|num|count|total|amount|price|value|year|month|day|hour|minute|second|age|index|page|limit|size|qty|quantity|score|rate|level)/.test(lower))
        return "number";
    return "unknown";
}
function makeContext(source) {
    const doc = docOf(source);
    const docLower = doc.replace(/\s+/g, " ").toLowerCase();
    const params = parseParams(source);
    const roles = new Map(params.map((name) => [name, inferRole(source, docLower, name)]));
    const fallback = docFallback(docLower);
    const range = docRange(docLower);
    return {
        source,
        docLower,
        params,
        roles,
        range,
        // The value a guard hands back: the contract's stated value
        // where there is one, else the caller's per-class default.
        fallback(defaultValue) {
            return fallback ?? defaultValue;
        },
        byRole(role) {
            for (const name of params)
                if (roles.get(name) === role)
                    return name;
            return null;
        },
        byRoles(list) {
            for (const role of list) {
                const name = this.byRole(role);
                if (name)
                    return name;
            }
            return null;
        },
        // The parameter an entry is about: the one its construct names,
        // else the first with one of the preferred roles, else the first.
        primary(entry, rolesPreferred = []) {
            if (entry && entry.construct) {
                for (const name of params) {
                    if (new RegExp(`\\b${escapeRegExp(name)}\\b`).test(entry.construct))
                        return name;
                }
            }
            return this.byRoles(rolesPreferred) ?? params[0] ?? null;
        },
        otherThan(name) {
            return params.find((candidate) => candidate !== name) ?? null;
        },
    };
}
// ---------------------------------------------------------------------------
// The guard catalogue: one builder per input class the extractor can
// emit. A builder receives the source context and the extractor entry
// and returns the one-line guard, or null when its shape does not fit
// this function (the suggestion is then reported as not offered for
// that shape, never guessed at). Parameter names in every guard come
// from the function itself, read by the context above.
// ---------------------------------------------------------------------------
const GUARDS = {
    "date-to-string": (ctx, entry) => {
        const o = ctx.primary(entry, ["object"]);
        return o ? `if (${o} && Object.values(${o}).some((v) => v && typeof v === "object" && typeof v.getTime === "function")) return undefined;` : null;
    },
    "undefined-keys-dropped": (ctx, entry) => {
        const o = ctx.primary(entry, ["object"]);
        return o ? `if (${o} && Object.values(${o}).includes(undefined)) return undefined;` : null;
    },
    "nan-infinity-to-null": (ctx, entry) => {
        const o = ctx.primary(entry, ["object"]);
        return o ? `if (${o} && Object.values(${o}).some((v) => typeof v === "number" && !Number.isFinite(v))) return undefined;` : null;
    },
    "map-radix": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.length > 1) return undefined;` : null;
    },
    "parseint-truncation": (ctx, entry) => {
        const s = ctx.byRole("string");
        if (s)
            return `if (typeof ${s} === "string" && /[.eE]/.test(${s})) return undefined;`;
        const a = ctx.byRole("array");
        if (a)
            return `if (${a} && ${a}.some((v) => typeof v === "string" && /[.eE]/.test(v))) return undefined;`;
        const p = ctx.primary(entry, []);
        return p ? `if (typeof ${p} === "string" && /[.eE]/.test(${p})) return undefined;` : null;
    },
    "type-coercion": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.length > 0 && ${a}.some((v) => typeof v !== typeof ${a}[0])) return undefined;` : null;
    },
    "integer-key-reordering": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.some((v, i) => i > 0 && typeof v === "number" && typeof ${a}[i - 1] === "number" && v < ${a}[i - 1])) return undefined;` : null;
    },
    "return-type-coerced-to-string": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.some((v) => typeof v === "number")) return undefined;` : null;
    },
    "tie-broken-by-key-order": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && new Set(${a}).size !== ${a}.length) return undefined;` : null;
    },
    "case-sensitive-sort": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.some((v) => typeof v === "string" && v !== v.toLowerCase())) return undefined;` : null;
    },
    "lexicographic-sort": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.some((v) => typeof v === "number" && Math.abs(v) >= 10)) return undefined;` : null;
    },
    "mutates-input": (ctx, entry) => {
        // The one copy-form guard: work on a copy, so the caller's list
        // is left as it was. A reassignment, not an early exit.
        // Known limit (recorded in review): in the normal battery flow
        // this class's case lands held, because the runner cannot
        // observe caller-side mutation across the worker boundary, so
        // this builder is reached when a caller-supplied result reports
        // the row as broke rather than through the battery flow itself.
        const a = ctx.primary(entry, ["array"]);
        return a ? `${a} = [...${a}];` : null;
    },
    "century-rule": (ctx, entry) => {
        const n = ctx.primary(entry, ["number"]);
        return n ? `if (${n} % 100 === 0 && ${n} % 400 !== 0) return false;` : null;
    },
    "month-end-overflow": (ctx, entry) => {
        const d = ctx.primary(entry, ["date"]);
        return d ? `if (${d} && typeof ${d}.getDate === "function" && ${d}.getDate() >= 29) return undefined;` : null;
    },
    "dst-24h-assumption": (ctx) => {
        if (ctx.params.length < 2)
            return null;
        const [first, second] = ctx.params;
        return `if (typeof ${first} === "number" && typeof ${second} === "number" && Math.abs(${second} - ${first}) % 86400000 !== 0) return undefined;`;
    },
    "floating-point-halfway": (ctx, entry) => {
        const n = ctx.primary(entry, ["number"]);
        return n ? `if (typeof ${n} === "number" && Math.abs((${n} * 100) % 1) > 0.49 && Math.abs((${n} * 100) % 1) < 0.51) return Math.round((${n} + Number.EPSILON) * 100) / 100;` : null;
    },
    "unrounded-float-total": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.length > 1) return undefined;` : null;
    },
    "missing-address": (ctx, entry) => {
        const fallback = ctx.fallback("undefined");
        const chain = (entry.construct || "").trim();
        if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(chain)) {
            const parts = chain.split(".");
            const prefixes = [];
            for (let k = 1; k < parts.length; k += 1)
                prefixes.push(parts.slice(0, k).join("."));
            return `if (${prefixes.map((prefix) => `!${prefix}`).join(" || ")}) return ${fallback};`;
        }
        const p = ctx.primary(entry, ["object"]);
        return p ? `if (!${p}) return ${fallback};` : null;
    },
    "empty-array": (ctx, entry) => {
        const fallback = ctx.fallback("0");
        const m = (entry.construct || "").match(/division by ([A-Za-z_$][\w$]*)\s*\.\s*length/);
        const a = m ? m[1] : ctx.primary(entry, ["array"]);
        return a ? `if (${a}.length === 0) return ${fallback};` : null;
    },
    "sum-overflow": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.some((v) => typeof v === "number" && Math.abs(v) > Number.MAX_VALUE / 2)) return undefined;` : null;
    },
    "zero-divisor": (ctx, entry) => {
        const m = (entry.construct || "").match(/parameter ([A-Za-z_$][\w$]*)/);
        const d = m ? m[1] : ctx.primary(entry, ["number"]);
        return d ? `if (${d} === 0) return ${ctx.fallback("undefined")};` : null;
    },
    "zero-total": (ctx, entry) => {
        const m = (entry.construct || "").match(/parameter ([A-Za-z_$][\w$]*)/);
        const d = m ? m[1] : ctx.primary(entry, ["number"]);
        return d ? `if (${d} === 0) return ${ctx.fallback("undefined")};` : null;
    },
    "empty-text": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (${s} === "") return ${ctx.fallback("0")};` : null;
    },
    "repeated-spaces": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s}.includes("  ")) return undefined;` : null;
    },
    "leading-trailing-spaces": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s} !== ${s}.trim()) return undefined;` : null;
    },
    "non-space-whitespace": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && /[\\t\\n\\r]/.test(${s})) return undefined;` : null;
    },
    "missing-second-part": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} !== "string" || ${s}.trim().split(" ").length < 2) return undefined;` : null;
    },
    "repeated-space-empty-part": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s}.includes("  ")) return undefined;` : null;
    },
    "surrogate-pair-reversal": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && [...${s}].length !== ${s}.length) return undefined;` : null;
    },
    "quoted-comma-field": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s}.includes('"')) return undefined;` : null;
    },
    "equals-in-value-truncated": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s}.split("=").length > 2) return undefined;` : null;
    },
    "value-not-percent-decoded": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s}.includes("%")) return undefined;` : null;
    },
    "multiple-dots": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s}.split(".").length > 2) return ${ctx.fallback("undefined")};` : null;
    },
    "no-dot": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && !${s}.includes(".")) return ${ctx.fallback("undefined")};` : null;
    },
    "dotfile": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s}.startsWith(".")) return ${ctx.fallback("undefined")};` : null;
    },
    "protocol-assumed": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && !${s}.includes("://")) return undefined;` : null;
    },
    "port-not-stripped": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && /\\/\\/[^/]*:\\d/.test(${s})) return undefined;` : null;
    },
    "substring-not-whole-word": (ctx) => {
        const strings = ctx.params.filter((name) => ctx.roles.get(name) === "string");
        if (strings.length < 2)
            return null;
        const [text, word] = strings;
        return `if (typeof ${text} === "string" && typeof ${word} === "string" && ${word} !== "" && ${text}.includes(${word})) return undefined;`;
    },
    "case-sensitive-count": (ctx) => {
        const strings = ctx.params.filter((name) => ctx.roles.get(name) === "string");
        if (strings.length < 2)
            return null;
        const [text, word] = strings;
        return `if (typeof ${text} === "string" && typeof ${word} === "string" && ${text}.toLowerCase().includes(${word}.toLowerCase()) && !${text}.includes(${word})) return undefined;`;
    },
    "nan-lookup": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        if (!a)
            return null;
        const target = ctx.otherThan(a);
        return target
            ? `if ((${a} && ${a}.some((v) => Number.isNaN(v))) || Number.isNaN(${target})) return undefined;`
            : `if (${a} && ${a}.some((v) => Number.isNaN(v))) return undefined;`;
    },
    "unsorted-input": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.some((v, i) => i > 0 && v < ${a}[i - 1])) return undefined;` : null;
    },
    "even-length": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.length % 2 === 0) return undefined;` : null;
    },
    "surrogate-pair-split": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && [...${s}].length !== ${s}.length) return undefined;` : null;
    },
    "leading-hash-assumed": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && !${s}.startsWith("#")) return undefined;` : null;
    },
    "shorthand-not-expanded": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s}.startsWith("#") && ${s}.length === 4) return undefined;` : null;
    },
    "negative-modulo": (ctx, entry) => {
        const n = ctx.primary(entry, ["number"]);
        return n ? `if (${n} < 0) return undefined;` : null;
    },
    "midnight-noon-zero-hour": (ctx, entry) => {
        const n = ctx.primary(entry, ["number"]);
        return n ? `if (${n} === 0 || ${n} === 12) return undefined;` : null;
    },
    "hours-wrap-at-24": (ctx, entry) => {
        const n = ctx.primary(entry, ["number"]);
        if (!n)
            return null;
        return /hour/.test(n)
            ? `if (${n} >= 24) return undefined;`
            : `if (${n} >= 86400) return undefined;`;
    },
    "falsy-values-removed": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.some((v) => v === 0 || v === false || v === "")) return undefined;` : null;
    },
    "falsy-stored-value": (ctx, entry) => {
        const o = ctx.primary(entry, ["object"]);
        return o ? `if (${o} && Object.values(${o}).some((v) => v === 0 || v === false || v === "")) return undefined;` : null;
    },
    "loose-equality-coercion": (ctx) => {
        if (ctx.params.length < 2)
            return null;
        const [first, second] = ctx.params;
        return `if (typeof ${first} !== typeof ${second}) return undefined;`;
    },
    "assumes-sorted-input": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.some((v, i) => i > 0 && v < ${a}[i - 1])) return undefined;` : null;
    },
    "shallow-nested-replacement": (ctx) => {
        const objects = ctx.params.filter((name) => ctx.roles.get(name) === "object");
        if (objects.length < 2) {
            if (ctx.params.length < 2)
                return null;
            const [first, second] = ctx.params;
            return `if (${first} && ${second} && Object.keys(${second}).some((k) => ${second}[k] && typeof ${second}[k] === "object" && ${first}[k] && typeof ${first}[k] === "object")) return undefined;`;
        }
        const [first, second] = objects;
        return `if (${first} && ${second} && Object.keys(${second}).some((k) => ${second}[k] && typeof ${second}[k] === "object" && ${first}[k] && typeof ${first}[k] === "object")) return undefined;`;
    },
    "whole-object-key-not-id": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && new Set(${a}.map((v) => v && v.id)).size !== ${a}.length) return undefined;` : null;
    },
    "flat-depth-one": (ctx, entry) => {
        const a = ctx.primary(entry, ["array"]);
        return a ? `if (${a} && ${a}.some((v) => Array.isArray(v) && v.some((w) => Array.isArray(w)))) return undefined;` : null;
    },
    "unequal-length": (ctx) => {
        const arrays = ctx.params.filter((name) => ctx.roles.get(name) === "array");
        if (arrays.length < 2)
            return null;
        const [first, second] = arrays;
        return `if (${first} && ${second} && ${first}.length !== ${second}.length) return undefined;`;
    },
    "page-off-by-one": (ctx, entry) => {
        const page = ctx.params.find((name) => /page/.test(name)) ?? ctx.primary(entry, ["number"]);
        return page ? `if (${page} === 1) return undefined;` : null;
    },
    "end-excluded": (ctx) => {
        const numbers = ctx.params.filter((name) => ctx.roles.get(name) === "number");
        if (numbers.length < 2)
            return null;
        const [first, second] = numbers;
        return `if (${first} === ${second}) return undefined;`;
    },
    "only-first-space-replaced": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s}.split(" ").length > 2) return undefined;` : null;
    },
    "punctuation-not-removed": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && /[^A-Za-z0-9 ]/.test(${s})) return undefined;` : null;
    },
    "case-sensitive-email": (ctx, entry) => {
        const a = ctx.byRole("array");
        const s = ctx.byRole("string");
        if (a && s && a !== s) {
            return `if (${a} && typeof ${s} === "string" && ${a}.some((u) => u && typeof u.email === "string" && u.email.toLowerCase() === ${s}.toLowerCase() && u.email !== ${s})) return undefined;`;
        }
        const p = ctx.primary(entry, ["string"]);
        return p ? `if (typeof ${p} === "string" && ${p} !== ${p}.toLowerCase()) return undefined;` : null;
    },
    "over-permissive-check": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && (${s}.split("@").length !== 2 || ${s}.startsWith("@"))) return undefined;` : null;
    },
    "rest-of-word-not-lowercased": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && /[A-Z]/.test(${s}.slice(1))) return undefined;` : null;
    },
    "negative-value": (ctx, entry) => {
        const n = ctx.primary(entry, ["number"]);
        if (!n)
            return null;
        const low = ctx.range ? ctx.range.low : "0";
        return `if (${n} < ${low}) return ${low};`;
    },
    "above-range-value": (ctx, entry) => {
        const n = ctx.primary(entry, ["number"]);
        if (!n)
            return null;
        return ctx.range
            ? `if (${n} > ${ctx.range.high}) return ${ctx.range.high};`
            : `if (${n} > 100) return undefined;`;
    },
    "small-and-negative-inputs": (ctx, entry) => {
        const n = ctx.primary(entry, ["number"]);
        return n ? `if (${n} < 2) return false;` : null;
    },
    "no-normalisation": (ctx, entry) => {
        const s = ctx.primary(entry, ["string"]);
        return s ? `if (typeof ${s} === "string" && ${s} !== ${s}.toLowerCase()) return undefined;` : null;
    },
};
// Classes with no guard: the fix is a change to the computation
// itself, not an early exit, so no one-line guard addresses them.
const NO_GUARD = {
    "zero-indexed-month": "the month number itself must gain one in the computation; an early exit cannot supply it",
    "year-not-padded": "the year itself must be padded where it is rendered; an early exit cannot supply it",
    "minutes-not-padded": "the minutes themselves must be padded where they are rendered; an early exit cannot supply them",
    "birthday-boundary": "the computation itself must compare month and day as well as year; an early exit cannot supply the comparison",
};
// The input classes with a guard builder above, sorted.
export function coveredGuardClasses() {
    return Object.keys(GUARDS).sort();
}
// The input classes deliberately offered no guard, sorted.
export function noGuardClasses() {
    return Object.keys(NO_GUARD).sort();
}
export function noGuardReason(inputClass) {
    return NO_GUARD[inputClass] ?? null;
}
// ---------------------------------------------------------------------------
// Guards for rows that carry no extractor entry: the standard battery
// probes and user-supplied inputs. The condition is built from the
// probe kind and the shape of the value that actually broke, read
// from the battery case that ran.
// ---------------------------------------------------------------------------
// A probe guard is offered only when its condition is built from
// the shape of the value that actually broke — or, for the two
// probes whose kind alone fully defines the condition (null, and
// an out-of-order list), from the probe kind itself. Where the
// breaking value's shape gives no condition that would fire for
// that value — an object value, a value of a shape the probe has
// no branch for, or no known value at all (no battery supplied) —
// this returns null and the row is reported as having no guard,
// never a guessed condition such as `=== 0` that cannot match the
// input that broke.
function guardForProbe(param, probe, value) {
    switch (probe) {
        case "null":
            // The probe kind itself is the condition: the breaking value
            // is null by construction, whatever the battery says.
            return `if (${param} === null) return undefined;`;
        case "empty":
            if (Array.isArray(value))
                return `if (Array.isArray(${param}) && ${param}.length === 0) return undefined;`;
            if (typeof value === "string")
                return `if (${param} === "") return undefined;`;
            if (value && typeof value === "object")
                return `if (${param} && typeof ${param} === "object" && Object.keys(${param}).length === 0) return undefined;`;
            return null;
        case "huge":
            if (typeof value === "string")
                return `if (typeof ${param} === "string" && ${param}.length > 100) return undefined;`;
            if (Array.isArray(value))
                return `if (Array.isArray(${param}) && ${param}.length > 100) return undefined;`;
            if (value && typeof value === "object")
                return `if (${param} && typeof ${param} === "object" && Object.keys(${param}).length > 100) return undefined;`;
            if (typeof value === "number") {
                // The threshold form only where the breaking number itself
                // clears it; a large-but-bounded number (a date probe's
                // far-future timestamp, say) gets the exact-value form, so
                // the offered condition always matches the breaking value.
                return Math.abs(value) > 1e100
                    ? `if (typeof ${param} === "number" && Math.abs(${param}) > 1e100) return undefined;`
                    : `if (${param} === ${JSON.stringify(value)}) return undefined;`;
            }
            return null;
        case "unicode":
            if (Array.isArray(value))
                return `if (Array.isArray(${param}) && ${param}.some((v) => typeof v === "string" && /[^\\x00-\\x7F]/.test(v))) return undefined;`;
            if (typeof value === "string")
                return `if (typeof ${param} === "string" && /[^\\x00-\\x7F]/.test(${param})) return undefined;`;
            return null;
        case "negative":
            if (Array.isArray(value))
                return `if (Array.isArray(${param}) && ${param}.some((v) => typeof v === "number" && v < 0)) return undefined;`;
            if (typeof value === "number")
                return `if (typeof ${param} === "number" && ${param} < 0) return undefined;`;
            return null;
        case "out-of-order":
            // As with null, the probe kind defines the shape: the
            // breaking value is an out-of-order list by construction.
            // Any other known shape gives no such condition.
            if (value !== undefined && !Array.isArray(value))
                return null;
            return `if (Array.isArray(${param}) && ${param}.some((v, i) => i > 0 && v < ${param}[i - 1])) return undefined;`;
        case "boundary":
            if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
                return `if (${param} === ${JSON.stringify(value)}) return undefined;`;
            }
            if (Array.isArray(value) && value.length === 1)
                return `if (Array.isArray(${param}) && ${param}.length === 1) return undefined;`;
            // An object value, a list of any other length, or an unknown
            // value gives no real condition: report no guard for the row
            // instead of a condition that can never fire for it.
            return null;
        default:
            return null;
    }
}
function guardForCustom(ctx, args) {
    if (!Array.isArray(args))
        return null;
    for (let k = 0; k < args.length; k += 1) {
        const param = ctx.params[k];
        if (!param)
            continue;
        if (args[k] === null)
            return `if (${param} === null) return undefined;`;
        if (args[k] === undefined)
            return `if (${param} === undefined) return undefined;`;
    }
    return null;
}
// ---------------------------------------------------------------------------
// Public surface: suggestions.
// ---------------------------------------------------------------------------
// The suggestion as one display line: the guard itself, stating the
// assumption it guards. This is the form a reader pastes; the guard
// field alone is the form verification inserts.
export function guardLine(suggestion) {
    return `${suggestion.guard} // Guards: ${suggestion.assumption}`;
}
function cantSuggest(functionName, reason) {
    return {
        functionName: functionName ?? null,
        testable: false,
        status: "can't test this yet",
        rejectionReason: reason ?? null,
        suggestions: [],
        withoutSuggestion: [],
        counts: { broke: 0, suggested: 0, withoutSuggestion: 0 },
    };
}
// Suggest guards for the broke assumptions in one runner result.
//
// options:
//   extraction  an extractor result to consume instead of running
//               the extractor here (same shape either way)
//   battery     the battery whose cases produced the result, when
//               the caller has it (from runBattery): it supplies the
//               input class and arguments of each case directly.
//               Without it, targeted rows still resolve through the
//               extractor entries, and standard rows through their
//               case ids.
//
// At most one suggestion is offered per broke assumption, however
// many rows tested it. The result is deterministic: broke groups are
// visited in the order their first row appears in the result.
export function suggestForResult(source, result, options = {}) {
    if (!result || typeof result !== "object" || !Array.isArray(result.rows)) {
        throw new TypeError("result must be a runner result");
    }
    if (result.rejected)
        return cantSuggest(result.functionName, result.rejectionReason);
    const extraction = options.extraction ?? extractAssumptions(source);
    if (!extraction.testable)
        return cantSuggest(extraction.functionName, extraction.rejectionReason);
    const ctx = makeContext(source);
    const caseById = new Map();
    if (options.battery && Array.isArray(options.battery.cases)) {
        for (const testCase of options.battery.cases)
            caseById.set(testCase.id, testCase);
    }
    const entryById = new Map(extraction.assumptions.map((entry) => [entry.id, entry]));
    const groups = [];
    const groupByKey = new Map();
    for (const row of result.rows) {
        const key = row.caseId ?? row.assumption;
        let group = groupByKey.get(key);
        if (!group) {
            group = { id: row.caseId ?? null, assumption: row.assumption ?? "", rows: [] };
            groupByKey.set(key, group);
            groups.push(group);
        }
        group.rows.push(row);
    }
    const brokeGroups = groups.filter((group) => group.rows.some((row) => row.status !== "held"));
    const suggestions = [];
    const withoutSuggestion = [];
    for (const group of brokeGroups) {
        const testCase = group.id ? caseById.get(group.id) : undefined;
        const entry = group.id ? entryById.get(group.id) : undefined;
        const inputClass = testCase?.inputClass ?? entry?.inputClass ?? null;
        const assumption = group.assumption || entry?.assumption || "";
        const noGuard = (reason) => withoutSuggestion.push({
            assumptionId: group.id, assumption, inputClass, reason,
        });
        if (entry) {
            if (NO_GUARD[entry.inputClass]) {
                noGuard(`no guard offered: ${NO_GUARD[entry.inputClass]}`);
                continue;
            }
            const builder = GUARDS[entry.inputClass];
            const guard = builder ? builder(ctx, entry) : null;
            if (!guard) {
                noGuard("no guard offered: no guard in the catalogue fits this function's shape");
                continue;
            }
            suggestions.push({
                assumptionId: group.id, assumption, inputClass: entry.inputClass,
                kind: "targeted", guard,
            });
            continue;
        }
        const standard = group.id ? group.id.match(/:standard:([A-Za-z_$][\w$]*):([a-z-]+)$/) : null;
        if (standard) {
            const [, param, probe] = standard;
            const paramIndex = ctx.params.indexOf(param);
            const value = testCase && paramIndex >= 0 ? testCase.args[paramIndex] : undefined;
            const guard = guardForProbe(param, probe, value);
            if (!guard) {
                noGuard("no guard offered: this probe gives no guard condition");
                continue;
            }
            suggestions.push({
                assumptionId: group.id, assumption, inputClass: null,
                kind: "standard", guard,
            });
            continue;
        }
        if (group.id && /:custom:\d+$/.test(group.id)) {
            const guard = guardForCustom(ctx, testCase?.args);
            if (!guard) {
                noGuard("no guard offered: the user-supplied input's shape gives no guard condition");
                continue;
            }
            suggestions.push({
                assumptionId: group.id, assumption, inputClass: null,
                kind: "custom", guard,
            });
            continue;
        }
        noGuard("no guard offered: this row does not map to a listed assumption");
    }
    return {
        functionName: extraction.functionName,
        testable: true,
        status: "suggestions listed",
        rejectionReason: null,
        suggestions,
        withoutSuggestion,
        counts: {
            broke: brokeGroups.length,
            suggested: suggestions.length,
            withoutSuggestion: withoutSuggestion.length,
        },
    };
}
// Run the battery and suggest guards for its result.
export async function suggestGuards(source, options = {}) {
    const { battery, result } = await runBattery(source, options);
    return suggestForResult(source, result, {
        battery,
        extraction: options.extraction,
    });
}
// ---------------------------------------------------------------------------
// Public surface: the guarded copy and verification.
// ---------------------------------------------------------------------------
function matchBracket(text, open) {
    const openCh = text[open];
    const closeCh = openCh === "(" ? ")" : openCh === "{" ? "}" : "]";
    let depth = 0;
    for (let k = open; k < text.length; k += 1) {
        if (text[k] === openCh)
            depth += 1;
        else if (text[k] === closeCh) {
            depth -= 1;
            if (depth === 0)
                return k;
        }
    }
    return -1;
}
// The index of the opening brace of the function's body, or -1 when
// the source has no block body (an expression-bodied arrow has
// nowhere to put a guard line).
function findBodyBrace(source) {
    const text = source.trimStart();
    const offset = source.length - text.length;
    const definition = text.match(/function\s+[A-Za-z_$][\w$]*\s*\(|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:function\s*(?:[A-Za-z_$][\w$]*)?\s*)?\(|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?\(|^(?:async\s+)?(?:function\s*(?:[A-Za-z_$][\w$]*)?\s*)?\(/);
    if (definition) {
        const open = text.indexOf("(", definition.index);
        const close = matchBracket(text, open);
        if (close === -1)
            return -1;
        let cursor = close + 1;
        while (cursor < text.length && /\s/.test(text[cursor]))
            cursor += 1;
        if (text.startsWith("=>", cursor)) {
            cursor += 2;
            while (cursor < text.length && /\s/.test(text[cursor]))
                cursor += 1;
        }
        return text[cursor] === "{" ? offset + cursor : -1;
    }
    const arrow = text.indexOf("=>");
    if (arrow === -1)
        return -1;
    let cursor = arrow + 2;
    while (cursor < text.length && /\s/.test(text[cursor]))
        cursor += 1;
    return text[cursor] === "{" ? offset + cursor : -1;
}
// Build the guarded copy of a source: every suggestion's guard line
// inserted at the top of the function body, in suggestion order.
// The copy is a new string in memory; the supplied source is never
// altered and nothing is written anywhere. Suggestions whose guard
// is not a single line, and every suggestion when the function has
// no block body, are reported as skipped with the reason.
export function buildGuardedSource(source, suggestions) {
    if (!Array.isArray(suggestions))
        throw new TypeError("suggestions must be a list");
    const skipped = [];
    const usable = [];
    for (const suggestion of suggestions) {
        if (!suggestion.guard || suggestion.guard.includes("\n")) {
            skipped.push({
                assumptionId: suggestion.assumptionId,
                reason: "the guard is not a single line",
            });
        }
        else {
            usable.push(suggestion);
        }
    }
    if (usable.length === 0) {
        return { guardedSource: null, applied: [], skipped };
    }
    const brace = findBodyBrace(source);
    if (brace === -1) {
        return {
            guardedSource: null,
            applied: [],
            skipped: [
                ...skipped,
                ...usable.map((suggestion) => ({
                    assumptionId: suggestion.assumptionId,
                    reason: "the function has no block body to hold a guard line",
                })),
            ],
        };
    }
    const lines = usable.map((suggestion) => `  ${suggestion.guard}`);
    const guardedSource = source.slice(0, brace + 1) + "\n" + lines.join("\n") + source.slice(brace + 1);
    return {
        guardedSource,
        applied: usable.map((suggestion) => suggestion.assumptionId),
        skipped,
    };
}
function groupStatus(result, assumptionId) {
    if (!result || result.rejected)
        return "broke";
    const rows = result.rows.filter((row) => (row.caseId ?? row.assumption) === assumptionId);
    if (rows.length === 0)
        return "broke";
    return rows.every((row) => row.status === "held") ? "held" : "broke";
}
// Re-run the identical cases against guarded copies of a source
// and report, per suggestion, whether its assumption flipped.
//
// The cases are the very list that produced the original result:
// they are passed to every run unchanged, and this function checks
// their signature (ids and arguments, in order) is the same after
// the re-runs as before them. That signature check covers the
// passed list itself — it shows the list was not mutated during
// the re-runs; it does not compare the cases against a separately
// supplied original result, so a caller passing both is
// responsible for the pair belonging together (runWithGuards
// always passes a consistent pair). An assumption flips only when
// it was broke in the original result and every row testing it
// held on the re-run.
//
// Each suggestion's verdict is read from an ISOLATED re-run: a
// guarded copy carrying only that one suggestion. Reading verdicts
// off a single combined copy (every suggestion inserted at once)
// would let one guard do another guard's work — a guard that never
// fires for its own row could be credited with a flip caused
// entirely by an earlier guard firing for the same input — and
// each suggestion is a standalone line a reader pastes on its own,
// so its verdict must hold for that guard itself. The combined
// copy is still built and run once, and its per-assumption outcome
// is reported on each verification as `combinedAfter` —
// supplementary data only; it never decides `flipped`. Anything
// else — a guard that changes nothing, a guarded copy the screen
// turns away, a skipped guard — leaves the assumption broke, and
// the report says so.
//
// options:
//   result  the original runner result for these cases, when the
//           caller already has it; without it, the original source
//           is run against the cases first
//   runner  sandbox limits passed through to every run
export async function verifyGuards(source, suggestions, cases, options = {}) {
    if (!Array.isArray(cases))
        throw new TypeError("cases must be a list");
    const signature = () => JSON.stringify(cases.map((testCase) => [testCase.id ?? null, argsToJson(testCase.args || [])]));
    const beforeSignature = signature();
    const before = options.result ?? await runCases(source, cases, options.runner ?? {});
    const built = buildGuardedSource(source, suggestions);
    if (!built.guardedSource) {
        return {
            guardedSource: null,
            result: null,
            identicalCases: signature() === beforeSignature,
            skipped: built.skipped,
            verifications: suggestions.map((suggestion) => ({
                assumptionId: suggestion.assumptionId,
                before: groupStatus(before, suggestion.assumptionId),
                after: groupStatus(before, suggestion.assumptionId),
                combinedAfter: groupStatus(before, suggestion.assumptionId),
                flipped: false,
            })),
        };
    }
    const after = await runCases(built.guardedSource, cases, options.runner ?? {});
    const skippedIds = new Set(built.skipped.map((entry) => entry.assumptionId));
    const combinedStatus = (suggestion) => (skippedIds.has(suggestion.assumptionId)
        ? groupStatus(before, suggestion.assumptionId)
        : groupStatus(after, suggestion.assumptionId));
    const verifications = [];
    for (const suggestion of suggestions) {
        const beforeStatus = groupStatus(before, suggestion.assumptionId);
        let afterStatus = beforeStatus;
        if (!skippedIds.has(suggestion.assumptionId)) {
            // The isolated re-run: a copy carrying only this suggestion.
            const isolated = buildGuardedSource(source, [suggestion]);
            if (isolated.guardedSource && isolated.skipped.length === 0) {
                const isolatedResult = await runCases(isolated.guardedSource, cases, options.runner ?? {});
                afterStatus = groupStatus(isolatedResult, suggestion.assumptionId);
            }
        }
        verifications.push({
            assumptionId: suggestion.assumptionId,
            before: beforeStatus,
            after: afterStatus,
            combinedAfter: combinedStatus(suggestion),
            flipped: beforeStatus === "broke" && afterStatus === "held",
        });
    }
    return {
        guardedSource: built.guardedSource,
        result: after,
        identicalCases: signature() === beforeSignature,
        skipped: built.skipped,
        verifications,
    };
}
// The whole flow in one call: generate the battery, run it, suggest
// guards for what broke, and verify those guards by re-running the
// identical battery against per-suggestion guarded copies (with the
// combined copy run as supplementary data). Returns every stage,
// so a caller can render the wall from the original result and the
// verdicts from the verification without re-deriving anything.
export async function runWithGuards(source, options = {}) {
    const { battery, result } = await runBattery(source, options);
    const suggestionResult = suggestForResult(source, result, {
        battery,
        extraction: options.extraction,
    });
    const verification = await verifyGuards(source, suggestionResult.suggestions, battery.cases, { result, runner: options.runner });
    return {
        battery,
        result,
        suggestions: suggestionResult,
        guardedSource: verification.guardedSource,
        guardedResult: verification.result,
        verifications: verification.verifications,
        identicalCases: verification.identicalCases,
    };
}
