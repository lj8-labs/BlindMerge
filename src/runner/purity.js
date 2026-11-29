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
//
// Bluntness cuts both ways, and that trade-off is owned here: because the
// rules match identifier text wherever it appears, a pure function can
// be turned away for a parameter named like a covered global (a parameter
// called location or process), or for a covered word sitting inside a
// string literal. Softening that needs real parsing and scope tracking,
// which belongs to the later extractor work; this gate keeps erring
// towards rejection rather than letting a non-pure function through.
//
// The rules match the thing reached for, not one spelling of reaching
// for it. Dot access, bracket access with a string key, and taking the
// object or function as a value to use under another name are all the
// same reach, so a covered root is turned away in every form except the
// forms listed as pure (for Math, calls to its pure members and its
// numeric constants). A name assembled at run time from pieces of text
// leaves no whole name in the source for any text screen to see, so the
// worker also removes these capabilities inside the sandbox realm
// itself: a spelling this screen cannot see still cannot take effect
// if the function runs.
//
// Comments are whitespace in JavaScript, so a comment can sit anywhere
// whitespace can — including between the tokens of a screened construct
// (between `function` and the `*` of a generator, or inside the wrapping
// parentheses of an async value). Screening the raw text would let a
// comment hide any construct whose pattern expects only whitespace
// between its tokens. The screen therefore never matches against the
// raw source: every check below runs against a comment-normalised view
// produced by stripComments, in which each comment is replaced by a
// single space. The normalisation is string-aware — it tracks string
// literals (single, double and template, including template
// interpolations) and regex literals, so comment-like text inside a
// string is left exactly as written and can neither start a comment
// that swallows the code after it nor be mangled into a new construct.
// Only the screening view is normalised; a function that passes is
// executed from its original source, untouched.

// Pure Math members and constants: the only forms in which Math may
// appear. The pure forms are a pure member reached by dot or by a
// string-literal bracket key (Math.floor, Math['floor']), a pure
// constant the same way, and a destructuring that names only pure
// members (const { floor } = Math). Anything else — Math.random in
// any spelling, Math used as a value, an alias of Math, a member
// this list does not name, a destructuring that names one — is
// turned away under the randomness rule below.
const PURE_MATH =
  "abs|acos|acosh|asin|asinh|atan|atan2|atanh|cbrt|ceil|clz32|cos|cosh|" +
  "exp|expm1|floor|fround|hypot|imul|log|log1p|log2|log10|max|min|pow|" +
  "round|sign|sin|sinh|sqrt|tan|tanh|trunc|PI|E|LN2|LN10|LOG2E|LOG10E|SQRT1_2|SQRT2";

// A destructuring of Math that names only pure members, each with an
// optional local alias: { floor }, { floor, max: biggest }, and so on.
// A destructuring naming anything else does not match this pattern at
// all, so its Math stays in the text the randomness rule tests. The
// pattern must end at the Math object itself: the trailing lookaheads
// refuse a following word character, dot or bracket, so the Math of a
// longer member expression (const { floor } = Math.random) is not
// consumed as a destructuring source and the randomness rule still
// judges that Math in full.
const PURE_MATH_DESTRUCTURING = new RegExp(
  `\\{\\s*(?:${PURE_MATH})(?:\\s*:\\s*[A-Za-z_$][\\w$]*)?` +
    `(?:\\s*,\\s*(?:${PURE_MATH})(?:\\s*:\\s*[A-Za-z_$][\\w$]*)?)*\\s*,?\\s*\\}\\s*=\\s*Math(?![\\w$])(?!\\s*[.\\[])`,
  "g",
);

// The source with every pure-member destructuring of Math removed, so
// the randomness rule only judges the Math uses that remain.
function withoutPureMathDestructuring(source) {
  return source.replace(PURE_MATH_DESTRUCTURING, "0");
}

// The comment-normalised view of a source: every comment replaced by a
// single space (a line comment keeps its ending newline), everything
// else copied exactly as written. The scanner is a small state machine
// over the lexical forms that can contain comment-like text: string
// literals are copied verbatim (escapes honoured), a template literal's
// interpolations are scanned as code (a comment in one is a real
// comment), and a regex literal is copied verbatim (a slash inside a
// character class does not end it). Telling a regex literal from a
// division sign needs the previous token: a slash opens a regex where
// a value cannot just have ended (after an operator, an opening
// bracket, a comma, or a keyword such as return), and divides where
// one could. That is the same heuristic a reader applies; a slash the
// heuristic reads as division in a place where a regex was meant could
// leave a comment-like sequence inside that regex unstripped, which
// can only leave more text for the rules to judge, never less.
const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete",
  "void", "case", "do", "else", "yield", "await", "throw",
]);

function stripComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  let mode = "code"; // code | single | double | template | regex | line | block
  let regexInClass = false;
  const interpDepths = []; // brace depth of each open template interpolation
  let lastChar = ""; // last significant character emitted in code
  let lastWord = ""; // last identifier or keyword emitted in code

  const noteCode = (ch) => {
    out += ch;
    if (/[A-Za-z_$]/.test(ch)) {
      lastWord += ch;
      lastChar = ch;
    } else if (/[\w$]/.test(ch)) {
      lastWord = "";
      lastChar = ch;
    } else if (!/\s/.test(ch)) {
      lastWord = "";
      lastChar = ch;
    }
  };

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    if (mode === "line") {
      if (ch === "\n") {
        mode = "code";
        out += ch;
      }
      i += 1;
      continue;
    }
    if (mode === "block") {
      if (ch === "*" && next === "/") {
        mode = "code";
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (mode === "single" || mode === "double") {
      const quote = mode === "single" ? "'" : '"';
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote || ch === "\n") mode = "code";
      i += 1;
      continue;
    }
    if (mode === "template") {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === "`") {
        mode = "code";
        lastChar = "`";
        lastWord = "";
        i += 1;
        continue;
      }
      if (ch === "$" && next === "{") {
        out += next;
        interpDepths.push(1);
        mode = "code";
        lastChar = "{";
        lastWord = "";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === "regex") {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === "[") regexInClass = true;
      else if (ch === "]") regexInClass = false;
      else if (ch === "/" && !regexInClass) {
        mode = "code";
        lastChar = "/";
        lastWord = "";
      } else if (ch === "\n") {
        mode = "code"; // an unterminated regex; hand the rest back as code
      }
      i += 1;
      continue;
    }

    // mode === "code"
    if (ch === "/" && next === "/") {
      out += " ";
      mode = "line";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      out += " ";
      mode = "block";
      i += 2;
      continue;
    }
    if (ch === "'") { mode = "single"; out += ch; lastChar = "'"; lastWord = ""; i += 1; continue; }
    if (ch === '"') { mode = "double"; out += ch; lastChar = '"'; lastWord = ""; i += 1; continue; }
    if (ch === "`") { mode = "template"; out += ch; i += 1; continue; }
    if (ch === "/") {
      const afterValue =
        /[\w$]/.test(lastChar) || lastChar === ")" || lastChar === "]" ||
        lastChar === "}" || lastChar === "'" || lastChar === '"' || lastChar === "`";
      const regexHere = !afterValue || REGEX_PREFIX_KEYWORDS.has(lastWord);
      if (regexHere) {
        mode = "regex";
        regexInClass = false;
        out += ch;
        lastChar = "/";
        lastWord = "";
        i += 1;
        continue;
      }
      noteCode(ch);
      i += 1;
      continue;
    }
    if (ch === "{" && interpDepths.length > 0) {
      interpDepths[interpDepths.length - 1] += 1;
      noteCode(ch);
      i += 1;
      continue;
    }
    if (ch === "}" && interpDepths.length > 0) {
      interpDepths[interpDepths.length - 1] -= 1;
      out += ch;
      lastChar = "}";
      lastWord = "";
      i += 1;
      if (interpDepths[interpDepths.length - 1] === 0) {
        interpDepths.pop();
        mode = "template";
      }
      continue;
    }
    noteCode(ch);
    i += 1;
  }
  return out;
}

const RULES = [
  {
    code: "uses-randomness",
    // Math in any form other than a pure member or constant (see
    // above): dot spelling, bracket spelling, alias, or the object
    // as a value. The negative lookaheads are the pure spellings: a
    // dot member and a string-literal bracket member.
    pattern: new RegExp(
      `\\bMath\\b(?!\\s*\\.\\s*(?:${PURE_MATH})\\b)(?!\\s*\\[\\s*['"\`](?:${PURE_MATH})['"\`]\\s*\\])`,
    ),
    reason: "It uses randomness, so its result would change between runs.",
  },
  {
    code: "reads-the-clock",
    // Any mention of Date at all: direct calls, bracket access, and
    // taking Date as a value under another name are all the same reach.
    pattern: /\bDate\b/,
    reason: "It reads the current time, so its result would change between runs.",
  },
  {
    code: "reads-the-clock",
    // Intl in any form. Some of it formats dates and times from the
    // wall clock (DateTimeFormat formats the current moment when no
    // moment is given), and the rest depends on locale data rather
    // than on the arguments alone. No Intl use is a pure function of
    // its inputs, so the whole global is turned away, like Date; the
    // worker strips it from the realm for the same reason, so a name
    // assembled at run time finds nothing either.
    pattern: /\bIntl\b/,
    reason: "It uses Intl, which can read the current time and the locale settings, so its result would change between runs.",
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
    code: "climbs-prototype-chain",
    // Stepping onto a prototype or a constructor is how evaluated code
    // tries to climb from a plain value to the realm's code-building
    // machinery; a pure function has no need of either step.
    pattern: /(?:\.\s*constructor\b|\[\s*['"]constructor['"]\s*\]|\b__proto__\b|\.\s*__proto__\b)/,
    reason: "It reaches beyond its own values, so it cannot be tested on inputs alone.",
  },
  {
    code: "writes-output",
    // Console in any form: dot call, bracket call, or the object taken
    // as a value under another name.
    pattern: /\bconsole\b/,
    reason: "It writes output as it runs, which is a side effect Prove It cannot test on inputs alone.",
  },
  {
    code: "dynamic-code",
    // eval and Function in any form, including taken as values to call
    // later under another name.
    pattern: /\b(?:eval|Function)\b/,
    reason: "It builds code while it runs, so what it does cannot be read from its inputs.",
  },
  {
    code: "touches-shared-state",
    // The global object in any form, including taken as a value: once a
    // function holds it, every global is reachable through computed
    // keys whose text this screen cannot see.
    pattern: /\b(?:globalThis|global)\b/,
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

// Async in every shape analyseSource accepts: an async declaration, a
// binding (const, let or var) of an async function or arrow in any of
// its forms, and a bare async expression, with or without wrapping
// parentheses. A bound value may itself be wrapped in one or more
// parentheses — const f = (async (x) => x) and the double-wrapped
// form are the same async function — so the shape allows opening
// parentheses before async both at the start of the source and
// between the binding and the value. The check is anchored to the
// start of the source (after the optional binding), so a parameter
// or a value inside the body that happens to be named async does not
// trip it: in const f = (async) => async + 1 the parenthesised word
// is a parameter list, and what follows it is a closing parenthesis,
// not one of the async continuations this shape requires.
const ASYNC_SHAPE =
  /^(?:\(\s*)*(?:(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:\(\s*)*)?async\s*(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/;

// A generator in any position. Calling a generator does not run its
// body at all — it hands back an iterator — so a generator result is
// not a value the runner can judge, and a row for one would report a
// call as tested when nothing in the body ran. Generators are turned
// away before execution, wherever the generator syntax appears, in
// line with this screen erring towards rejection. This shape is only
// ever tested against the comment-normalised view (see checkPurity),
// so the \s* between function and * also covers a comment sitting
// there — function /* note */ *gen, or a line comment in the same
// gap, is the same generator.
const GENERATOR_SHAPE = /\bfunction\s*\*/;

// Returns { ok: true, name } or { ok: false, code, reason }.
// Async functions are turned away: a promise result cannot be judged
// synchronously by the runner, and timers/microtasks sit outside the
// hard limits the sandbox enforces.
export function checkPurity(source) {
  // Every check runs against the comment-normalised view, never the
  // raw source: a comment is whitespace, so it must not be able to
  // hide any screened construct from any rule. The shape is read from
  // the same view, so a comment between a binding and its value (or in
  // any other whitespace position) cannot change the shape either.
  const screened = typeof source === "string" ? stripComments(source) : source;
  const shape = analyseSource(screened);
  if (!shape.ok) return shape;
  if (ASYNC_SHAPE.test(screened.trim())) {
    return {
      ok: false,
      code: "async-function",
      reason: "It runs asynchronously, so its result cannot be tested on inputs alone yet.",
    };
  }
  if (GENERATOR_SHAPE.test(screened)) {
    return {
      ok: false,
      code: "generator-function",
      reason: "It is a generator, which hands back a list of values over time instead of returning one result, so it cannot be tested on inputs alone yet.",
    };
  }
  const mathText = withoutPureMathDestructuring(screened);
  for (const rule of RULES) {
    if (rule.pattern.test(rule.code === "uses-randomness" ? mathText : screened)) {
      return { ok: false, code: rule.code, reason: rule.reason };
    }
  }
  return { ok: true, name: shape.name, kind: shape.kind };
}
