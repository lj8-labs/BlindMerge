// Guard templates for Java: for a Java run whose assumptions
// did not all hold, the suggested guard lines, as text only,
// in the shared SuggestResult shape src/guard/suggest.ts
// defines.
//
// The JavaScript suggester builds its guards from the
// extractor's entries and the battery's standard probes. This
// stage works the way the Python and C# guards do: from the
// Java battery's cases, which carry the input class each
// probe belongs to. For every group of broke rows whose case
// names a covered input class, the template for that class is
// offered with the probed parameter's name substituted in.
// Groups whose class has no template are listed as without a
// suggestion, with the reason, never silently dropped and
// never given a guard that does not fit: the no-guard honesty
// the JavaScript catalogue keeps with its own no-guard
// classes.
//
// The fallback a template returns is the neutral value of the
// shape the method itself returns: read from the baseline
// row's returned value where the run has one (an empty string
// when the method returns a string, 0 for a number, false for
// a boolean, null otherwise: arrays and collections have no
// neutral literal that fits every return type, so they take
// null), and from the probed parameter's baseline shape where
// it does not. A developer takes the guard as a starting
// point and the fallback is the part they are most likely to
// adjust. The empty templates use the test the declared
// shape carries: an array is tested through its length field,
// a collection or map through its size() method. A shape that
// carries neither (a scalar, or a type the battery could not
// classify) is listed as without a suggestion rather than
// offered a line that does not compile.

import {
  generateJavaBattery,
  readJavaFunctionShape,
} from "../battery/java.js";
import type { JavaParam } from "../battery/java.js";
import type { Battery, BatteryCase } from "../battery/generate.js";
import type { FunctionResult, RunnerRow } from "../runner/sandbox.js";
import type {
  GuardSuggestion,
  SuggestResult,
  Unsuggested,
} from "./suggest.js";

export interface JavaSuggestOptions {
  battery?: Battery;
}

// The fallback literal for a value's shape: the neutral value
// of that shape, as a Java literal.
function fallbackFor(value: unknown): string {
  if (typeof value === "string") return '""';
  if (typeof value === "number") return "0";
  if (typeof value === "boolean") return "false";
  if (typeof value === "bigint") return "0";
  return "null";
}

// The guard template per input class: the parameter name and
// the fallback are substituted into the line. Each line is a
// complete Java statement a developer can paste at the top of
// the method. The empty-list and empty-dict classes are not
// here: their lines name the length field or size() method of
// the probed parameter's declared shape, so
// suggestJavaForResult builds them itself.
const TEMPLATES: Record<string, (param: string, fallback: string) => string> = {
  "none-input": (param, fallback) => `if (${param} == null) return ${fallback};`,
  "empty-string": (param, fallback) => `if (${param} == null || ${param}.isEmpty()) return ${fallback};`,
  // Double.isNaN takes a double; a float parameter converts to
  // double implicitly, so the one template serves both.
  "nan-input": (param, fallback) => `if (Double.isNaN(${param})) return ${fallback};`,
  "infinite-input": (param, fallback) =>
    `if (Double.isInfinite(${param})) return ${fallback};`,
  "negative-number": (param, fallback) => `if (${param} < 0) return ${fallback};`,
  "zero-input": (param, fallback) => `if (${param} == 0) return ${fallback};`,
};

// The input classes with a Java guard template, sorted. The
// empty-list and empty-dict classes are covered by the
// shape-dependent lines suggestJavaForResult builds, not by
// TEMPLATES entries.
export function coveredJavaGuardClasses(): string[] {
  return [...Object.keys(TEMPLATES), "empty-dict", "empty-list"].sort();
}

function cantSuggest(
  functionName: string | null,
  rejectionReason: string | null,
): SuggestResult {
  return {
    functionName,
    testable: false,
    status: "not testable",
    rejectionReason,
    suggestions: [],
    withoutSuggestion: [],
    counts: { broke: 0, suggested: 0, withoutSuggestion: 0 },
  };
}

// Suggest Java guards for a completed Java run's broke
// assumptions. Mirrors suggestForResult's grouping and
// accounting: rows group by case, a group is broke when any
// of its rows did not hold, and every broke group lands
// either in suggestions or in withoutSuggestion.
export function suggestJavaForResult(
  source: string,
  result: FunctionResult,
  options: JavaSuggestOptions = {},
): SuggestResult {
  if (!result || typeof result !== "object" || !Array.isArray(result.rows)) {
    throw new TypeError("result must be a runner result");
  }
  if (result.rejected) return cantSuggest(result.functionName, result.rejectionReason);
  const battery = options.battery ?? generateJavaBattery(source);
  if (!battery.testable) {
    return cantSuggest(battery.functionName, battery.rejectionReason);
  }

  // The empty test for one parameter's declared shape, read
  // from the source the way the battery reads it: an array is
  // tested through its length field, a collection or map
  // through its size() method. Null when the shape carries
  // neither or cannot be read. The shapes are read lazily,
  // once, the first time an empty group needs one.
  let shapeByParam: Map<string, JavaParam["shape"]> | null = null;
  const emptyTestFor = (param: string): string | null => {
    if (shapeByParam === null) {
      shapeByParam = new Map();
      const fnShape = readJavaFunctionShape(source);
      if (fnShape !== null) {
        for (const entry of fnShape.params) shapeByParam.set(entry.name, entry.shape);
      }
    }
    const shape = shapeByParam.get(param);
    if (shape === undefined) return null;
    if (shape.kind === "array") return `${param}.length == 0`;
    if (shape.kind === "collection" || shape.kind === "dictionary") {
      return `${param}.size() == 0`;
    }
    return null;
  };

  const caseById = new Map<string, BatteryCase>();
  for (const testCase of battery.cases) caseById.set(testCase.id, testCase);
  const baselineByParam = new Map<string, unknown>();
  // The baseline value per parameter comes from the battery's
  // baseline argument list, in parameter order; the parameter
  // names come from the cases' own param fields and the
  // standard-case ids, in first-seen order.
  const paramOrder: string[] = [];
  for (const testCase of battery.cases) {
    if (testCase.param && !paramOrder.includes(testCase.param)) {
      paramOrder.push(testCase.param);
    }
  }
  paramOrder.forEach((param, index) => {
    const argsIndex = battery.baselineArgs.length === paramOrder.length
      ? index
      : -1;
    baselineByParam.set(param, argsIndex >= 0 ? battery.baselineArgs[argsIndex] : undefined);
  });

  // The fallback shape for this method's guards: what the
  // baseline call returned, when it returned. Every template
  // in one result shares it, because every guard is a line in
  // the same method.
  const baselineRow = result.rows.find(
    (row) => row.caseId !== null && row.caseId.endsWith(":standard:baseline"),
  );
  const resultFallback = baselineRow && "value" in baselineRow
    ? fallbackFor(baselineRow.value)
    : null;

  interface RowGroup { id: string | null; assumption: string; rows: RunnerRow[] }
  const groups: RowGroup[] = [];
  const groupByKey = new Map<string, RowGroup>();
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
  const brokeGroups = groups.filter(
    (group) => group.rows.some((row) => row.status !== "held" && row.outcome !== "could-not-run"),
  );

  const suggestions: GuardSuggestion[] = [];
  const withoutSuggestion: Unsuggested[] = [];
  for (const group of brokeGroups) {
    const testCase = group.id ? caseById.get(group.id) : undefined;
    const inputClass = testCase?.inputClass ?? null;
    const assumption = group.assumption || "";
    const noGuard = (reason: string) => withoutSuggestion.push({
      assumptionId: group.id, assumption, inputClass, reason,
    });

    if (!testCase) {
      noGuard("no guard offered: this row does not map to a battery case");
      continue;
    }
    if (inputClass === null) {
      noGuard("no guard offered: this probe gives no guard condition");
      continue;
    }
    const param = testCase.param;
    if (!param) {
      noGuard("no guard offered: the probed parameter could not be named");
      continue;
    }
    const fallback = resultFallback ?? fallbackFor(baselineByParam.get(param));
    if (inputClass === "empty-list" || inputClass === "empty-dict") {
      // The lines whose text depends on the probed parameter's
      // declared shape: an array is tested through length, a
      // collection or map through size(), and a shape with
      // neither is offered no guard rather than a line that
      // does not compile.
      const emptyTest = emptyTestFor(param);
      if (emptyTest === null) {
        noGuard(
          "no guard offered: the probed parameter's declared shape has no length field or size() method to test for empty",
        );
        continue;
      }
      suggestions.push({
        assumptionId: group.id,
        assumption,
        inputClass,
        kind: testCase.kind,
        guard: `if (${emptyTest}) return ${fallback};`,
      });
      continue;
    }
    const template = TEMPLATES[inputClass];
    if (!template) {
      noGuard(`no guard offered: no Java guard template fits the ${inputClass} class yet`);
      continue;
    }
    suggestions.push({
      assumptionId: group.id,
      assumption,
      inputClass,
      kind: testCase.kind,
      guard: template(param, fallback),
    });
  }

  return {
    functionName: result.functionName,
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
