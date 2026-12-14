// The values stage for Python: the battery of concrete inputs a
// Python function is tested against, in the shared Battery shape
// src/battery/generate.ts defines.
//
// What is shared and what is not, stated plainly. The battery's
// case shapes, its cap and its accounting are the engine's. The
// values themselves are Python's, chosen through the battery
// value mapping (src/runner/python-values.ts): None where
// JavaScript's battery would send null, Python booleans, Python
// lists and dicts, a calendar date for a date-shaped parameter.
// And generation here is the standard battery only: the baseline
// call plus one-at-a-time probes per parameter. The targeted
// cases, the ones aimed at a specific extracted assumption, wait
// on the Python extractor rule pack (card 174); when it lands,
// its targeted cases join this battery through the same case
// shape, the way the JavaScript generator's targeted builders
// feed its battery. Until then this stage claims nothing
// targeted: counts.targeted is always zero, by construction.
//
// Parameters are read from the Python parse tree. A parameter's
// baseline is its literal default when the def gives one (a
// number, a string, True, False, None, or a literal list, tuple
// or dict of those); otherwise a neutral value chosen from the
// parameter's name, the small table below. The name table is a
// starting point, not an inference: the probes matter more than
// the baseline, and every probe is a substitution over it.
import { parsePython, walkPython } from "../parser/python.js";
import { analysePythonSource, checkPythonPurity, parameterNames, } from "../runner/purity-python.js";
import { runPythonCases } from "../runner/python-sandbox.js";
import { BATTERY_CAP } from "./generate.js";
// Read a literal default expression's value, or undefined when
// the expression is not a literal this reader evaluates (a name,
// a call, a computed expression). Returning undefined for "not a
// literal" is unambiguous here because a literal None default
// reads as null, never undefined.
function literalValue(node) {
    switch (node.type) {
        case "integer":
            return Number.parseInt(node.text.replace(/_/g, ""), 10);
        case "float": {
            const parsed = Number.parseFloat(node.text.replace(/_/g, ""));
            return Number.isNaN(parsed) ? undefined : parsed;
        }
        case "true":
            return true;
        case "false":
            return false;
        case "none":
            return null;
        case "string": {
            // Simple quoted strings only: one string node with no
            // interpolation parts. The content is read with the common
            // escapes resolved; anything fancier is not a literal this
            // reader evaluates.
            const parts = node.namedChildren;
            if (parts.length > 0)
                return undefined;
            const text = node.text;
            const quote = text.startsWith('"""') || text.startsWith("'''")
                ? text.slice(0, 3)
                : text.slice(0, 1);
            if (!text.endsWith(quote) || text.length < quote.length * 2)
                return undefined;
            const inner = text.slice(quote.length, text.length - quote.length);
            if (inner.includes("\\")) {
                return inner
                    .replace(/\\n/g, "\n")
                    .replace(/\\t/g, "\t")
                    .replace(/\\r/g, "\r")
                    .replace(/\\\\/g, "\\")
                    .replace(/\\'/g, "'")
                    .replace(/\\"/g, '"');
            }
            return inner;
        }
        case "list":
        case "tuple": {
            const items = [];
            for (const child of node.namedChildren) {
                const item = literalValue(child);
                if (item === undefined)
                    return undefined;
                items.push(item);
            }
            return items;
        }
        case "dictionary": {
            const out = {};
            for (const pair of node.namedChildren) {
                if (pair.type !== "pair")
                    return undefined;
                const keyNode = pair.childForFieldName("key");
                const valueNode = pair.childForFieldName("value");
                if (keyNode === null || valueNode === null)
                    return undefined;
                const key = literalValue(keyNode);
                const val = literalValue(valueNode);
                if (typeof key !== "string" || val === undefined)
                    return undefined;
                out[key] = val;
            }
            return out;
        }
        case "unary_operator": {
            const operand = node.namedChildren[0];
            if (operand === undefined || !node.text.startsWith("-"))
                return undefined;
            const inner = literalValue(operand);
            return typeof inner === "number" ? -inner : undefined;
        }
        default:
            return undefined;
    }
}
// The parameters one parameters (or lambda_parameters) node
// binds, with their literal defaults where given. Mirrors the
// name reader in src/runner/purity-python.ts and adds the
// default each name carries.
function readParams(parameters) {
    const names = parameterNames(parameters);
    const params = names.map((name) => ({
        name,
        hasDefault: false,
        defaultValue: undefined,
    }));
    if (parameters === null)
        return params;
    const byName = new Map(params.map((param) => [param.name, param]));
    for (const child of parameters.namedChildren) {
        if (child.type === "default_parameter" || child.type === "typed_default_parameter") {
            const nameNode = child.childForFieldName("name");
            const valueNode = child.childForFieldName("value");
            const param = nameNode !== null ? byName.get(nameNode.text) : undefined;
            if (param !== undefined && valueNode !== null) {
                param.hasDefault = true;
                param.defaultValue = literalValue(valueNode);
            }
        }
    }
    return params;
}
// The function's name and parameters, read from its own source:
// the def (or lambda) the purity screen's analysis names. Null
// when the source is not a single analysable function.
export function readPythonFunctionShape(source) {
    const analysis = analysePythonSource(source);
    if (!analysis.ok)
        return null;
    const tree = parsePython(source);
    const defs = [];
    const lambdas = [];
    walkPython(tree.rootNode, (node) => {
        if (node.type === "function_definition") {
            const nameNode = node.childForFieldName("name");
            if (nameNode !== null && nameNode.text === analysis.name)
                defs.push(node);
        }
        if (node.type === "lambda")
            lambdas.push(node);
    });
    const fn = defs[0] ?? lambdas[0] ?? null;
    if (fn === null)
        return null;
    const parameters = fn.childForFieldName("parameters");
    return { name: analysis.name, params: readParams(parameters) };
}
// The neutral baseline for a parameter with no usable literal
// default, chosen from its name. See the header: a starting
// point, not an inference.
function neutralBaseline(name) {
    const lower = name.toLowerCase();
    if (/(list|items|values|numbers|elements|arr|seq|args)/.test(lower))
        return [1, 2, 3];
    if (/(date|dob|birth|today|day|when)/.test(lower)) {
        return new Date(Date.UTC(2026, 0, 15));
    }
    if (/(dict|config|settings|mapping|options|record)/.test(lower))
        return { a: 1 };
    if (/(user|person|profile)/.test(lower))
        return { name: "Ada" };
    if (/(name|text|word|sentence|title|path|file|input|str|label)/.test(lower)) {
        return "Ada Lovelace";
    }
    if (/(flag|enabled|is_|has_)/.test(lower))
        return true;
    return 10;
}
// The probes for one parameter, as [probe name, input class,
// value] triples: the standard stresses, in Python's values.
// Probe names fit the battery's standard-case id shape
// (<fn>:standard:<param>:<probe>), the same shape the
// JavaScript guard suggester reads.
function probesFor(baseline) {
    const probes = [["null", "none-input", null]];
    if (Array.isArray(baseline)) {
        probes.push(["empty", "empty-list", []]);
    }
    else if (typeof baseline === "string") {
        probes.push(["empty", "empty-string", ""]);
        probes.push(["repeated-space", "repeated-space", "a  b"]);
    }
    else if (typeof baseline === "number") {
        probes.push(["zero", "zero-input", 0]);
        probes.push(["negative", "negative-number", -1]);
        probes.push(["nan", "nan-input", NaN]);
        probes.push(["infinity", "infinite-input", Infinity]);
    }
    else if (typeof baseline === "boolean") {
        probes.push(["boundary", null, !baseline]);
    }
    else if (baseline instanceof Date) {
        probes.push(["boundary", null, new Date(Date.UTC(2026, 0, 31))]);
    }
    else if (baseline !== null && typeof baseline === "object") {
        probes.push(["empty", "empty-dict", {}]);
    }
    return probes;
}
// Generate the Python battery for one function's source.
export function generatePythonBattery(source, options = {}) {
    const cap = options.cap ?? BATTERY_CAP;
    const screen = checkPythonPurity(source);
    const shape = screen.ok ? readPythonFunctionShape(source) : null;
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
    const baselineArgs = shape.params.map((param) => param.defaultValue !== undefined ? param.defaultValue : neutralBaseline(param.name));
    const all = [];
    all.push({
        id: `${shape.name}:standard:baseline`,
        assumption: "",
        args: [...baselineArgs],
        kind: "standard",
    });
    shape.params.forEach((param, index) => {
        for (const [probe, inputClass, value] of probesFor(baselineArgs[index])) {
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
// Run the Python battery and return both halves, mirroring
// src/battery/generate.ts's runBattery.
export async function runPythonBattery(source, options = {}) {
    const battery = generatePythonBattery(source, options);
    const result = await runPythonCases(source, battery.cases, options.runner ?? {});
    return { battery, result };
}
