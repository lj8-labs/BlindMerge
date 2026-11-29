// Deterministic purity screen for the sandbox runner.
//
// Prove It only runs pure functions: a result that depends only on the
// arguments, with no side effects. This screen is a fixed set of rules —
// the same source always gets the same answer, and nothing here guesses.
// A function that trips a rule is not run at all; it is handed back with a
// plain-language reason the wall can show as-is.
//
// The screen is deliberately blunt: it looks at the source text for the
// constructs that reach outside a pure computation. Later cards own the
// fuller extractor; this screen is the runner's own safety gate, and it
// errs on the side of turning a function away.

const RULES = [
  {
    code: "uses-randomness",
    pattern: /\bMath\s*\.\s*random\b/,
    reason: "It uses randomness, so its result would change between runs.",
  },
  {
    code: "reads-the-clock",
    pattern: /\bDate\b/,
    reason: "It reads the current time, so its result would change between runs.",
  },
  {
    code: "uses-timers",
    pattern: /\b(?:setTimeout|setInterval|setImmediate|queueMicrotask)\b/,
    reason: "It schedules work for later, which is a side effect Prove It cannot test on inputs alone.",
  },
  {
    code: "touches-dom",
    pattern: /\b(?:document|window|localStorage|sessionStorage|navigator|location|alert)\b/,
    reason: "It touches the page or browser storage, so it cannot be tested on inputs alone.",
  },
  {
    code: "uses-network",
    pattern: /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\b/,
    reason: "It reads or writes the network, so it cannot be tested on inputs alone.",
  },
  {
    code: "loads-code",
    pattern: /\b(?:require|import|process|__dirname|__filename|module\s*\.\s*exports|exports\s*\.)\b/,
    reason: "It reaches for code or the surrounding program outside itself, so it cannot be tested on inputs alone.",
  },
  {
    code: "writes-output",
    pattern: /\bconsole\s*\./,
    reason: "It writes output as it runs, which is a side effect Prove It cannot test on inputs alone.",
  },
  {
    code: "dynamic-code",
    pattern: /\b(?:eval|Function)\s*\(/,
    reason: "It builds code while it runs, so what it does cannot be read from its inputs.",
  },
  {
    code: "touches-shared-state",
    pattern: /\b(?:globalThis|global)\s*[.[]/,
    reason: "It changes state outside itself, so it cannot be tested on inputs alone.",
  },
];

// Extract the display name and a normalised callable form from the source
// shapes the runner accepts:
//   function add(a, b) { ... }
//   const add = (a, b) => ...
//   const add = function (a, b) { ... }
//   (a, b) => ...            (anonymous expression; display name "fn")
//   a => ...                 (anonymous expression; display name "fn")
export function analyseSource(source) {
  if (typeof source !== "string" || source.trim() === "") {
    return { ok: false, code: "empty-source", reason: "No function was supplied." };
  }
  const text = source.trim();

  const declaration = text.match(/^function\s+([A-Za-z_$][\w$]*)\s*\(/);
  if (declaration) return { ok: true, name: declaration[1], kind: "declaration" };

  const bound = text.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\()/);
  if (bound) return { ok: true, name: bound[1], kind: "bound" };

  const boundSingle = text.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/);
  if (boundSingle) return { ok: true, name: boundSingle[1], kind: "bound" };

  if (/^(?:async\s+)?(?:function\b|\()/.test(text) || /^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(text)) {
    return { ok: true, name: "fn", kind: "expression" };
  }

  return {
    ok: false,
    code: "unsupported-shape",
    reason: "Prove It could not lift this function out to test it on its own yet.",
  };
}

// Returns { ok: true, name } or { ok: false, code, reason }.
// Async functions are turned away: a promise result cannot be judged
// synchronously by the runner, and timers/microtasks sit outside the
// hard limits the sandbox enforces.
export function checkPurity(source) {
  const shape = analyseSource(source);
  if (!shape.ok) return shape;
  if (/^\s*(?:const\s+\w+\s*=\s*)?async\b/.test(source.trim()) || /^async\s+function\b/.test(source.trim())) {
    return {
      ok: false,
      code: "async-function",
      reason: "It runs asynchronously, so its result cannot be tested on inputs alone yet.",
    };
  }
  for (const rule of RULES) {
    if (rule.pattern.test(source)) {
      return { ok: false, code: rule.code, reason: rule.reason };
    }
  }
  return { ok: true, name: shape.name, kind: shape.kind };
}
