// Guard templates for C#: for a C# run whose assumptions did
// not all hold, the suggested guard lines, as text only, in the
// shared SuggestResult shape src/guard/suggest.ts defines.
//
// The JavaScript suggester builds its guards from the
// extractor's entries and the battery's standard probes. This
// stage works the way the Python guard does: from the C#
// battery's cases, which carry the input class each probe
// belongs to. For every group of broke rows whose case names a
// covered input class, the template for that class is offered
// with the probed parameter's name substituted in. Groups whose
// class has no template are listed as without a suggestion, with
// the reason, never silently dropped and never given a guard
// that does not fit: the no-guard honesty the JavaScript
// catalogue keeps with its own no-guard classes.
//
// The fallback a template returns is the neutral value of the
// shape the method itself returns: read from the baseline row's
// returned value where the run has one (an empty string when
// the method returns a string, 0 for a number, false for a
// boolean, null otherwise: arrays and objects have no neutral
// literal that fits every return type, so they take null), and
// from the probed parameter's baseline shape where it does not.
// A developer takes the guard as a starting point and the
// fallback is the part they are most likely to adjust. The
// collection templates use the member the declared shape
// carries: Count for a dictionary, and for the empty-list
// template the member the probed parameter's own declared
// shape records (Length for an array, Count for a List<T> and
// the other named collection types). A collection shape that
// carries neither member (IEnumerable<T>) is listed as
// without a suggestion rather than offered a line naming a
// member the type does not have.

import {
  generateCSharpBattery,
  readCSharpFunctionShape,
} from "../battery/csharp.js";
import type { CSharpParam } from "../battery/csharp.js";
import type { Battery, BatteryCase } from "../battery/generate.js";
import type { FunctionResult, RunnerRow } from "../runner/sandbox.js";
import type {
  GuardSuggestion,
  SuggestResult,
  Unsuggested,
} from "./suggest.js";

export interface CSharpSuggestOptions {
  battery?: Battery;
}

// The fallback literal for a value's shape: the neutral value
// of that shape, as a C# literal.
function fallbackFor(value: unknown): string {
  if (typeof value === "string") return '""';
  if (typeof value === "number") return "0";
  if (typeof value === "boolean") return "false";
  if (typeof value === "bigint") return "0";
  return "null";
}

// The guard template per input class: the parameter name and
// the fallback are substituted into the line. Each line is a
// complete C# statement a developer can paste at the top of
// the method. The empty-list class is not here: its line
// names the count member of the probed parameter's declared
// shape, so suggestCSharpForResult builds it itself.
const TEMPLATES: Record<string, (param: string, fallback: string) => string> = {
  "none-input": (param, fallback) => `if (${param} == null) return ${fallback};`,
  "empty-string": (param, fallback) => `if (string.IsNullOrEmpty(${param})) return ${fallback};`,
  "empty-dict": (param, fallback) => `if (${param}.Count == 0) return ${fallback};`,
  // double.IsNaN takes a double; a float parameter converts to
  // double implicitly, so the one template serves both.
  "nan-input": (param, fallback) => `if (double.IsNaN(${param})) return ${fallback};`,
  "infinite-input": (param, fallback) =>
    `if (double.IsInfinity(${param})) return ${fallback};`,
  "negative-number": (param, fallback) => `if (${param} < 0) return ${fallback};`,
  "zero-input": (param, fallback) => `if (${param} == 0) return ${fallback};`,
};

// The input classes with a C# guard template, sorted. The
// empty-list class is covered by the shape-dependent line
// suggestCSharpForResult builds, not by a TEMPLATES entry.
export function coveredCSharpGuardClasses(): string[] {
  return [...Object.keys(TEMPLATES), "empty-list"].sort();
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

// Suggest C# guards for a completed C# run's broke
// assumptions. Mirrors suggestForResult's grouping and
// accounting: rows group by case, a group is broke when any of
// its rows did not hold, and every broke group lands either in
// suggestions or in withoutSuggestion.
export function suggestCSharpForResult(
  source: string,
  result: FunctionResult,
  options: CSharpSuggestOptions = {},
): SuggestResult {
  if (!result || typeof result !== "object" || !Array.isArray(result.rows)) {
    throw new TypeError("result must be a runner result");
  }
  if (result.rejected) return cantSuggest(result.functionName, result.rejectionReason);
  const battery = options.battery ?? generateCSharpBattery(source);
  if (!battery.testable) {
    return cantSuggest(battery.functionName, battery.rejectionReason);
  }

  // The count member of one parameter's declared shape, read
  // from the source the way the battery reads it, with a
  // nullable wrapper unwrapped (a List<int>? is guarded the
  // way a List<int> is). Null when the shape carries neither
  // member or cannot be read. The shapes are read lazily,
  // once, the first time an empty-list group needs one.
  let shapeByParam: Map<string, CSharpParam["shape"]> | null = null;
  const collectionCountMember = (param: string): "Length" | "Count" | null => {
    if (shapeByParam === null) {
      shapeByParam = new Map();
      const fnShape = readCSharpFunctionShape(source);
      if (fnShape !== null) {
        for (const entry of fnShape.params) shapeByParam.set(entry.name, entry.shape);
      }
    }
    let shape = shapeByParam.get(param);
    while (shape !== undefined && shape.kind === "nullable") shape = shape.inner;
    if (shape === undefined || shape.kind !== "collection") return null;
    return shape.countMember ?? null;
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
  // baseline call returned, when it returned. Every template in
  // one result shares it, because every guard is a line in the
  // same method.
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
    if (inputClass === "empty-list") {
      // The one line whose text depends on the probed
      // parameter's declared shape: an array is tested through
      // Length, a named collection through Count, and a shape
      // with neither member (IEnumerable<T>) is offered no
      // guard rather than a line that does not compile.
      const member = collectionCountMember(param);
      if (member === null) {
        noGuard(
          "no guard offered: the probed parameter's declared shape has no Length or Count member to test for empty",
        );
        continue;
      }
      suggestions.push({
        assumptionId: group.id,
        assumption,
        inputClass,
        kind: testCase.kind,
        guard: `if (${param}.${member} == 0) return ${fallback};`,
      });
      continue;
    }
    const template = TEMPLATES[inputClass];
    if (!template) {
      noGuard(`no guard offered: no C# guard template fits the ${inputClass} class yet`);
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
