// Java tests. Run with: npm test
//
// Two packs share this file. The discovery and purity screen
// tests cover the Java stages (src/parser/java.js,
// src/runner/purity-java.js, src/discovery/java.js): grammar
// loading, the screen rules and discovery eligibility against
// the locked Java benchmark corpus. The harness runner tests
// cover src/runner/java.js: they need a JDK (javac and java),
// skip their execution tests on a machine without one, and
// reproduce the locked corpus outcomes through the harness
// on a machine with one. The harness module and the purity
// screen both export an analyseJavaSource, so the harness
// one is imported here as analyseHarnessSource.
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseJava, stripJavaComments, functionParseErrorJava } from "../src/parser/java.js";
import { PARSE_ERROR_REASON } from "../src/parser/parse.js";
import { analyseJavaSource, checkJavaPurity } from "../src/runner/purity-java.js";
import {
  classifyJavaPath,
  discoverJavaInSource,
  discoverJavaInTree,
} from "../src/discovery/java.js";
import {
  JAVA_EXTENSIONS,
  javaAdapter,
  screenJava,
} from "../src/language/java.js";
import { adapterForFile, adapterForId, registeredAdapters } from "../src/language/adapter.js";
import { extractJavaAssumptions } from "../src/extractor/extract-java.js";
import {
  analyseJavaSource as analyseHarnessSource,
  findJavaToolchain,
  runJavaCases,
  runJavaSingle,
} from "../src/runner/java.js";

// ---------------------------------------------------------------------------
// Parser: grammar loading, comments, parse errors
// ---------------------------------------------------------------------------

test("the Java grammar loads and parses under the installed tree-sitter runtime", () => {
  // tree-sitter-java 0.23.5 declares a peer range of tree-sitter
  // ^0.21.1 while the repo installs tree-sitter 0.25, and the
  // committed .npmrc resolves that mismatch with legacy peer
  // resolution (the same position tree-sitter-typescript is in).
  // This test is the evidence that route rests on: the grammar
  // loads into the installed runtime and parses generics, records
  // and annotations with no error nodes. If a future grammar or
  // runtime change breaks that, this test fails before the
  // mismatch can be waved through.
  const source =
    "import java.util.List;\n" +
    "public class Box<T> {\n" +
    "    private final List<T> values;\n" +
    "    public Box(List<T> values) { this.values = values; }\n" +
    "    @Override public String toString() { return \"box\"; }\n" +
    "}\n" +
    "record Point(int x, int y) {}\n";
  const tree = parseJava(source);
  assert.equal(tree.rootNode.type, "program");
  assert.equal(tree.rootNode.hasError, false);
});

test("stripJavaComments replaces each comment with a space and leaves string contents alone", () => {
  const source =
    "public class A {\n    // greeting\n    static String s() { return \"a//b\"; } /* tail */\n}\n";
  const stripped = stripJavaComments(source);
  assert.ok(!stripped.includes("greeting"));
  assert.ok(!stripped.includes("tail"));
  assert.ok(stripped.includes('"a//b"'), "a // inside a string is not a comment");
  assert.ok(stripped.includes("static String s()"));
  assert.equal(parseJava(stripped).rootNode.hasError, false);
  const plain = "public class A {\n    static int f() { return 1; }\n}\n";
  assert.equal(stripJavaComments(plain), plain);
});

test("functionParseErrorJava turns a broken method away and passes a clean one", () => {
  assert.equal(functionParseErrorJava("public static int broken(int x) { return x + ; }"), PARSE_ERROR_REASON);
  assert.equal(functionParseErrorJava("public static int fine(int x) { return x; }"), null);
  assert.equal(functionParseErrorJava(""), null);
});

// ---------------------------------------------------------------------------
// Screen: shapes
// ---------------------------------------------------------------------------

test("analyseJavaSource reads method shapes and refuses the shapes it cannot lift out", () => {
  assert.deepEqual(analyseJavaSource("public static int add(int a, int b) { return a + b; }"), {
    ok: true,
    name: "add",
    kind: "declaration",
  });
  assert.deepEqual(analyseJavaSource("void add(String item) { items.add(item); }"), {
    ok: true,
    name: "add",
    kind: "declaration",
  });
  // A constructor creates an object; it is not a method.
  assert.equal(analyseJavaSource("public Box(int x) { this.x = x; }").ok, false);
  assert.equal(analyseJavaSource("public Box(int x) { this.x = x; }").code, "unsupported-shape");
  // A method with no body has nothing to run.
  assert.equal(analyseJavaSource("public abstract int value();").code, "unsupported-shape");
  assert.equal(analyseJavaSource("private int count;").code, "unsupported-shape");
  assert.equal(analyseJavaSource("").code, "empty-source");
});

// ---------------------------------------------------------------------------
// Screen: rules
// ---------------------------------------------------------------------------

test("checkJavaPurity passes plain pure methods and the recorded allowances", () => {
  const clean = checkJavaPurity("public static int add(int a, int b) { return a + b; }");
  assert.equal(clean.ok, true);
  assert.equal(clean.name, "add");
  assert.equal(clean.kind, "declaration");
  // Pure Math members are the JDK's pure reaches.
  assert.equal(checkJavaPurity("static double r(double x) { return Math.round(x * 100) / 100.0; }").ok, true);
  // Building a path value touches no file (the os.path allowance,
  // mirrored): new File and Paths.get are values, not file access.
  assert.equal(checkJavaPurity("static String n(String p) { return new java.io.File(p).getName(); }").ok, true);
  assert.equal(checkJavaPurity("static String n(String p) { return java.nio.file.Paths.get(p).toString(); }").ok, true);
  // The parse-tree screen reads constructs, not text: a comment
  // or a string that mentions a covered construct is not one.
  assert.equal(checkJavaPurity("static int f() { // System.out.println(1)\n return 1; }").ok, true);
  assert.equal(checkJavaPurity('static String f() { return "System.out.println"; }').ok, true);
});

test("checkJavaPurity turns away the covered constructs, each under its rule code", () => {
  const cases = [
    ["static double f() { return Math.random(); }", "uses-randomness"],
    ["static int f() { return new java.util.Random().nextInt(); }", "uses-randomness"],
    ["static String f() { return java.util.UUID.randomUUID().toString(); }", "uses-randomness"],
    ["static long f() { return System.currentTimeMillis(); }", "reads-the-clock"],
    ["static String f() { return java.time.LocalDate.now().toString(); }", "reads-the-clock"],
    ["static long f() { return new java.util.Date().getTime(); }", "reads-the-clock"],
    ["static int f() { return java.util.Calendar.getInstance().get(java.util.Calendar.YEAR); }", "reads-the-clock"],
    ["static void f() { try { Thread.sleep(1); } catch (InterruptedException e) { } }", "uses-timers"],
    ["static Object f() throws Exception { return new java.net.Socket(\"x\", 80); }", "uses-network"],
    ["static String f() { return System.getenv(\"HOME\"); }", "reads-the-environment"],
    ["static String f() { return System.getProperty(\"user.home\"); }", "reads-the-environment"],
    ["static String f(java.nio.file.Path p) throws Exception { return java.nio.file.Files.readString(p); }", "touches-filesystem"],
    ["static Object f() throws Exception { return new java.io.FileInputStream(\"x\"); }", "touches-filesystem"],
    ["static Object f() throws Exception { return Class.forName(\"x\"); }", "loads-code"],
    ["static void f() { System.out.println(\"x\"); }", "writes-output"],
    ["static int f() throws Exception { return System.in.read(); }", "reads-input"],
    ["static Class<?> f(Object x) { return x.getClass(); }", "climbs-prototype-chain"],
  ];
  for (const [source, code] of cases) {
    const verdict = checkJavaPurity(source);
    assert.equal(verdict.ok, false, source);
    assert.equal(verdict.code, code, source);
  }
});

// ---------------------------------------------------------------------------
// Path classification
// ---------------------------------------------------------------------------

test("classifyJavaPath sorts paths into the shared buckets with Java conventions", () => {
  assert.equal(classifyJavaPath("src/main/java/app/App.java"), null);
  assert.equal(classifyJavaPath("third_party/lib/Foo.java"), "dependency code");
  assert.equal(classifyJavaPath("repo/.git/Foo.java"), "not source");
  assert.equal(classifyJavaPath("target/generated/Foo.java"), "generated/vendored");
  assert.equal(classifyJavaPath("build/Foo.java"), "generated/vendored");
  assert.equal(classifyJavaPath("src/test/java/app/AppTest.java"), "test file (out of v1 scan scope)");
  assert.equal(classifyJavaPath("src/AppTest.java"), "test file (out of v1 scan scope)");
  assert.equal(classifyJavaPath("src/TestApp.java"), "test file (out of v1 scan scope)");
  assert.equal(classifyJavaPath("src/AppTests.java"), "test file (out of v1 scan scope)");
  assert.equal(classifyJavaPath("src/AppTestCase.java"), "test file (out of v1 scan scope)");
  assert.equal(classifyJavaPath("src/App.py"), "not Java");
  assert.equal(classifyJavaPath(""), "not source");
});

// ---------------------------------------------------------------------------
// Discovery in one source
// ---------------------------------------------------------------------------

test("discoverJavaInSource finds methods with kinds, lines and the public exported rule", () => {
  const source =
    "public class Maths {\n" +
    "    public static int add(int a, int b) { return a + b; }\n" +
    "    private static int hidden(int x) { return x; }\n" +
    "    public int twice(int x) { return x * 2; }\n" +
    "}\n";
  const found = discoverJavaInSource("src/main/java/app/Maths.java", source);
  assert.equal(found.functions.length, 3);
  const [add, hidden, twice] = found.functions;
  assert.equal(add.name, "add");
  assert.equal(add.kind, "declaration");
  assert.equal(add.line, 2);
  assert.equal(add.exported, true);
  assert.equal(add.eligible, true);
  assert.equal(hidden.line, 3);
  assert.equal(hidden.exported, false);
  assert.equal(twice.kind, "method");
  assert.equal(twice.line, 4);
  assert.equal(twice.exported, true);
  assert.equal(twice.eligible, true);
});

// Methods copied verbatim from the locked Java benchmark corpus
// (~/workspace/blindmerge/benchmark/java/BenchmarkFunctions.java),
// inside the corpus's own class shape. The corpus's ground truth
// lists exactly one input mutation among them: sortDescending,
// whose doc comment promises the original array is left unchanged
// while the code sorts it in place.
const CORPUS_SOURCE = `import java.util.ArrayList;
import java.util.Arrays;
import java.util.Calendar;
import java.util.Date;
import java.util.List;
import java.util.TreeSet;

public class BenchmarkFunctions {

    public static String getInitials(String fullName) {
        String[] parts = fullName.trim().split(" ");
        return "" + Character.toUpperCase(parts[0].charAt(0))
                + Character.toUpperCase(parts[1].charAt(0));
    }

    public static int countWords(String text) {
        return text.split(" ").length;
    }

    public static String truncate(String text, int maxLength) {
        if (text.length() <= maxLength) {
            return text;
        }
        return text.substring(0, maxLength);
    }

    public static int averageInts(int[] numbers) {
        int total = 0;
        for (int n : numbers) {
            total += n;
        }
        return total / numbers.length;
    }

    public static double median(int[] numbers) {
        int mid = numbers.length / 2;
        return numbers[mid];
    }

    public static int[] sortDescending(int[] numbers) {
        Arrays.sort(numbers);
        for (int i = 0; i < numbers.length / 2; i++) {
            int tmp = numbers[i];
            numbers[i] = numbers[numbers.length - 1 - i];
            numbers[numbers.length - 1 - i] = tmp;
        }
        return numbers;
    }

    public static Calendar addOneMonth(Calendar date) {
        Calendar result = (Calendar) date.clone();
        result.set(Calendar.MONTH, result.get(Calendar.MONTH) + 1);
        return result;
    }

    public static List<String> uniqueInOrder(String[] values) {
        return new ArrayList<>(new TreeSet<>(Arrays.asList(values)));
    }

    public static long daysBetween(Date startDate, Date endDate) {
        long msPerDay = 1000L * 60 * 60 * 24;
        return (endDate.getTime() - startDate.getTime()) / msPerDay;
    }

    public static String formatDate(Calendar date) {
        int year = date.get(Calendar.YEAR);
        int month = date.get(Calendar.MONTH);
        int day = date.get(Calendar.DAY_OF_MONTH);
        return String.format("%d-%02d-%02d", year, month, day);
    }

    public static int getLast(int[] numbers) {
        return numbers[numbers.length];
    }

    public static double[] parseNumbers(String[] strings) {
        double[] result = new double[strings.length];
        for (int i = 0; i < strings.length; i++) {
            result[i] = Integer.parseInt(strings[i]);
        }
        return result;
    }

    public static boolean isEven(int n) {
        return n % 2 == 0;
    }

    public static long sumArray(int[] numbers) {
        long total = 0;
        for (int n : numbers) {
            total += n;
        }
        return total;
    }

    public static int gcd(int a, int b) {
        a = Math.abs(a);
        b = Math.abs(b);
        while (b != 0) {
            int remainder = a % b;
            a = b;
            b = remainder;
        }
        return a;
    }

    public static int clamp(int value, int min, int max) {
        if (value < min) {
            return min;
        }
        if (value > max) {
            return max;
        }
        return value;
    }

    public static String joinWithComma(String[] parts) {
        return String.join(",", parts);
    }
}
`;

test("discoverJavaInSource classifies the locked corpus's methods by their recorded behaviour", () => {
  const found = discoverJavaInSource("src/main/java/BenchmarkFunctions.java", CORPUS_SOURCE);
  assert.equal(found.functions.length, 17);
  const ineligible = found.functions.filter((fn) => !fn.eligible);
  assert.equal(ineligible.length, 1);
  assert.equal(ineligible[0].name, "sortDescending");
  assert.equal(ineligible[0].reason, "Mutates its input argument (numbers)");
  for (const fn of found.functions) {
    assert.equal(fn.exported, true, fn.name);
    assert.equal(fn.kind, "declaration", fn.name);
  }
  // addOneMonth mutates a clone, not its argument: eligible.
  const addOneMonth = found.functions.find((fn) => fn.name === "addOneMonth");
  assert.equal(addOneMonth.eligible, true);
});

test("discoverJavaInSource slices carry the Javadoc, so contract-driven claims fire", () => {
  // The card 182 gate defect: the per-function slice used to
  // start at the method declaration and drop the preceding
  // Javadoc, so the extractor's contract-driven rules could
  // never fire on a discovered function. These four corpus
  // claims are the ones the gate found missing through the
  // adapter; each must now fire from the discovery slice alone.
  const source = `import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.TreeSet;

public class BenchmarkFunctions {
    /**
     * Returns true when every character of the string is an ASCII
     * digit (0 to 9). The empty string returns false.
     */
    public static boolean isAllDigits(String text) {
        if (text.isEmpty()) {
            return false;
        }
        for (int i = 0; i < text.length(); i++) {
            if (!Character.isDigit(text.charAt(i))) {
                return false;
            }
        }
        return true;
    }

    /** Returns a person's age in whole years on the given date. */
    public static int calculateAge(java.time.LocalDate dateOfBirth,
                                   java.time.LocalDate today) {
        return today.getYear() - dateOfBirth.getYear();
    }

    /**
     * Returns the unique values from an array, in the order they
     * first appear.
     */
    public static List<String> uniqueInOrder(String[] values) {
        return new ArrayList<>(new TreeSet<>(Arrays.asList(values)));
    }

    /**
     * Returns the number of characters in the text, not counting
     * any whitespace characters.
     */
    public static int lengthWithoutSpaces(String text) {
        return text.replace(" ", "").length();
    }
}
`;
  const found = discoverJavaInSource("src/main/java/BenchmarkFunctions.java", source, {
    includeSource: true,
  });
  const contractClaims = [
    ["isAllDigits", "non-ascii-digits"],
    ["calculateAge", "birthday-boundary"],
    ["uniqueInOrder", "sorted-not-first-appearance"],
    ["lengthWithoutSpaces", "non-space-whitespace"],
  ];
  for (const [name, inputClass] of contractClaims) {
    const fn = found.functions.find((candidate) => candidate.name === name);
    assert.ok(fn.source.startsWith("/**"), `${name} slice starts with its Javadoc`);
    const result = extractJavaAssumptions(fn.source);
    assert.equal(result.testable, true, name);
    assert.ok(
      result.assumptions.some((assumption) => assumption.inputClass === inputClass),
      `${name}/${inputClass} fires from the discovery slice`,
    );
  }
});

test("discoverJavaInSource does not pull unrelated preceding text into a slice", () => {
  const source = `public class M {
    /** Doc for A. */
    public static int a() { return 1; }
    // a plain comment, not a Javadoc
    public static int b() { return 2; }
    /** Doc for C, attached to the field below. */
    private static int helper = 3;
    public static int c() { return helper; }
  }`;
  const found = discoverJavaInSource("src/main/java/app/M.java", source, { includeSource: true });
  const a = found.functions.find((fn) => fn.name === "a");
  assert.ok(a.source.startsWith("/**"), a.source);
  const b = found.functions.find((fn) => fn.name === "b");
  assert.ok(!b.source.startsWith("//"), b.source);
  const c = found.functions.find((fn) => fn.name === "c");
  assert.ok(!c.source.includes("Doc for C"), c.source);
});

test("discoverJavaInSource classifies input-mutating shapes as ineligible", () => {
  const wrap = (body) =>
    "public class M {\n    " + body + "\n}\n";
  const cases = [
    ["public static void f(int[] numbers) { numbers[0] = 1; }", "numbers"],
    ["public static void f(int[] counts) { counts[0] += 1; }", "counts"],
    ["public static void f(java.util.List<String> items, String x) { items.add(x); }", "items"],
    ["public static void f(Config cfg) { cfg.mode = 1; }", "cfg"],
    ["public static void f(java.util.List<String> items) { java.util.Collections.sort(items); }", "items"],
    ["public static void f(java.util.List<String> items, String x) { java.util.List<String> copy = items; copy.add(x); }", "items"],
  ];
  for (const [body, param] of cases) {
    const found = discoverJavaInSource("src/main/java/app/M.java", wrap(body));
    assert.equal(found.functions.length, 1, body);
    assert.equal(found.functions[0].eligible, false, body);
    assert.equal(found.functions[0].reason, `Mutates its input argument (${param})`, body);
  }
  // Rebinding a parameter's own name is not visible to the
  // caller in Java (pass by value), so it stays eligible.
  const rebound = discoverJavaInSource(
    "src/main/java/app/M.java",
    wrap("public static int f(int a) { a = a + 1; return a; }"),
  );
  assert.equal(rebound.functions[0].eligible, true);
});

test("discoverJavaInSource applies the class-level state extension in both directions", () => {
  const wrap = (members) => "public class M {\n" + members + "\n}\n";
  const read = discoverJavaInSource(
    "src/main/java/app/M.java",
    wrap("    private static int total = 0;\n    public static int read() { return total; }"),
  );
  assert.equal(read.functions[0].eligible, false);
  assert.equal(
    read.functions[0].reason,
    "Reads class-level state (total) that can change between calls",
  );
  const write = discoverJavaInSource(
    "src/main/java/app/M.java",
    wrap("    private static int total = 0;\n    public static void bump() { total = total + 1; }"),
  );
  assert.equal(write.functions[0].eligible, false);
  assert.equal(write.functions[0].reason, "Mutates class-level state (total)");
  const mutateFinal = discoverJavaInSource(
    "src/main/java/app/M.java",
    wrap(
      "    private static final java.util.List<String> CACHE = new java.util.ArrayList<>();\n" +
        "    public static void add(String s) { CACHE.add(s); }",
    ),
  );
  assert.equal(mutateFinal.functions[0].eligible, false);
  assert.equal(mutateFinal.functions[0].reason, "Mutates class-level state (CACHE)");
  // A final field holding a plain literal cannot change between
  // calls, so reading it is not state.
  const literal = discoverJavaInSource(
    "src/main/java/app/M.java",
    wrap("    private static final int LIMIT = 10;\n    public static int cap(int x) { return Math.min(x, LIMIT); }"),
  );
  assert.equal(literal.functions[0].eligible, true);
  // A qualified reach into another type in the same file reads
  // that type's class-level state.
  const qualified = discoverJavaInSource(
    "src/main/java/app/M.java",
    "class Other {\n    static int total = 0;\n}\n" +
      "public class M {\n    public static int read() { return Other.total; }\n}\n",
  );
  const readFn = qualified.functions.find((fn) => fn.name === "read");
  assert.equal(readFn.eligible, false);
  assert.equal(readFn.reason, "Reads class-level state (total) that can change between calls");
});

test("discoverJavaInSource separates receiver mutation from input mutation on methods", () => {
  const source =
    "public class Basket {\n" +
    "    private java.util.List<String> items;\n" +
    "    private int count;\n" +
    "    public int size() { return items.size(); }\n" +
    "    public void add(String item) { this.items.add(item); }\n" +
    "    public void reset() { count = 0; }\n" +
    "    public void clearAll(java.util.List<String> xs) { xs.clear(); }\n" +
    "}\n";
  const found = discoverJavaInSource("src/main/java/app/Basket.java", source);
  assert.equal(found.functions.length, 4);
  const [size, add, reset, clearAll] = found.functions;
  assert.equal(size.kind, "method");
  assert.equal(size.eligible, true);
  assert.equal(add.eligible, false);
  assert.equal(add.reason, "Mutates the object it is called on (this), which is not one of its arguments");
  assert.equal(reset.eligible, false);
  assert.equal(reset.reason, "Mutates the object it is called on (this), which is not one of its arguments");
  assert.equal(clearAll.eligible, false);
  assert.equal(clearAll.reason, "Mutates its input argument (xs)");
});

test("discoverJavaInSource counts unbound lambdas and leaves bound ones alone", () => {
  const source =
    "public class M {\n" +
    "    public static void run(java.util.List<String> xs) {\n" +
    "        Runnable r = () -> { };\n" +
    "        xs.forEach(x -> { });\n" +
    "    }\n" +
    "}\n";
  const found = discoverJavaInSource("src/main/java/app/M.java", source);
  assert.equal(found.functions.length, 1);
  assert.equal(found.functions[0].eligible, true);
  assert.equal(found.anonymousCallbacks, 1);
});

test("discoverJavaInSource surfaces screen refusals and parse errors as ineligibility", () => {
  const printed = discoverJavaInSource(
    "src/main/java/app/M.java",
    "public class M {\n    public static void f(int x) { System.out.println(x); }\n}\n",
  );
  assert.equal(printed.functions[0].eligible, false);
  assert.equal(
    printed.functions[0].reason,
    "It writes output as it runs, which is a side effect BlindMerge cannot test on inputs alone.",
  );
  const broken = discoverJavaInSource(
    "src/main/java/app/M.java",
    "public class M {\n" +
      "    public static int ok(int x) { return x; }\n" +
      "    public static int broken(int x) { return x + ; }\n" +
      "}\n",
  );
  const okFn = broken.functions.find((fn) => fn.name === "ok");
  const brokenFn = broken.functions.find((fn) => fn.name === "broken");
  assert.equal(okFn.eligible, true);
  assert.equal(brokenFn.eligible, false);
  assert.equal(brokenFn.reason, PARSE_ERROR_REASON);
  const classified = discoverJavaInSource(
    "src/test/java/app/MTest.java",
    "public class MTest {\n    public static int f(int x) { return x; }\n}\n",
  );
  assert.equal(classified.classification, "test file (out of v1 scan scope)");
  assert.equal(classified.functions.length, 0);
});

// ---------------------------------------------------------------------------
// Discovery over a tree
// ---------------------------------------------------------------------------

test("discoverJavaInTree accounts for every file and function", () => {
  const result = discoverJavaInTree([
    {
      path: "src/main/java/app/A.java",
      source:
        "public class A {\n" +
        "    public static int ok(int x) { return x; }\n" +
        "    public static void bad(int[] items) { items[0] = 1; }\n" +
        "}\n",
    },
    { path: "src/main/java/app/Empty.java", source: "public class Empty {\n    private int count;\n}\n" },
    { path: "src/test/java/app/ATest.java", source: "public class ATest {\n    public static int t(int x) { return x; }\n}\n" },
    { path: "third_party/lib/V.java", source: "public class V {\n    public static int v(int x) { return x; }\n}\n" },
    { path: "src/main/java/app/C.py", source: "def c(x):\n    return x\n" },
  ]);
  const { summary } = result;
  assert.equal(summary.filesSeen, 5);
  assert.equal(summary.filesScanned, 2);
  assert.equal(summary.filesSkipped, 3);
  assert.equal(summary.testFiles, 1);
  assert.equal(summary.dependencyFiles, 1);
  assert.equal(summary.functionsFound, 2);
  assert.equal(summary.eligible, 1);
  assert.equal(summary.ineligible, 1);
  assert.equal(summary.filesSeen, summary.filesScanned + summary.filesSkipped);
  assert.equal(summary.functionsFound, summary.eligible + summary.ineligible);
  assert.equal(result.functions[0].name, "ok");
  assert.equal(result.ineligible[0].name, "bad");
});

// ---------------------------------------------------------------------------
// Language stage surface
// ---------------------------------------------------------------------------

test("the Java stages are exported in adapter shape, and the adapter is registered", () => {
  assert.deepEqual(JAVA_EXTENSIONS, [".java"]);
  assert.equal(screenJava, checkJavaPurity);
  // Registration landed as its own change (card 207) once every
  // stage existed: adapterForFile claims .java files for Java.
  assert.equal(adapterForFile("src/main/java/app/App.java"), javaAdapter);
  assert.equal(adapterForId("java"), javaAdapter);
  assert.deepEqual(
    registeredAdapters().map((adapter) => adapter.id),
    ["javascript", "typescript", "python", "csharp", "java"],
  );
});

const toolchain = await findJavaToolchain();
const noJdk = toolchain ? false : "no JDK (javac and java) found on this machine";

// ----------------------------------------------------------------
// Source shape (no JDK needed)
// ----------------------------------------------------------------

test("analyseJavaSource reads the package and the public type", () => {
  const shape = analyseHarnessSource(
    "package dev.example;\n\npublic class Widget {\n  public static int f() { return 1; }\n}\n",
  );
  assert.equal(shape.packageName, "dev.example");
  assert.equal(shape.fileName, "Widget.java");
  assert.deepEqual(shape.classNames, ["dev.example.Widget"]);
});

test("analyseJavaSource wraps a bare method in a generated class", () => {
  const shape = analyseHarnessSource("public static int twice(int n) { return n * 2; }");
  assert.equal(shape.packageName, null);
  assert.equal(shape.fileName, "BlindMergeTarget.java");
  assert.deepEqual(shape.classNames, ["BlindMergeTarget"]);
  assert.match(shape.unit, /public class BlindMergeTarget \{/);
  assert.match(shape.unit, /twice/);
});

test("analyseJavaSource gives a bare method the standard import declarations", () => {
  // The card 182 gate defect: the generated unit carried no
  // import declarations, so a bare method naming Calendar,
  // Date, List or LocalDate failed to compile whenever the
  // pipeline fed it per-function source. The unit now opens
  // with the standard floor an ordinary Java file carries.
  const shape = analyseHarnessSource("public static int twice(int n) { return n * 2; }");
  assert.ok(
    shape.unit.startsWith("import java.util.*;\nimport java.time.*;\n"),
    shape.unit,
  );
  // A whole-file source keeps its own text exactly: its own
  // imports are its own business.
  const whole = "import java.util.List;\n\npublic class W {\n  public static int f() { return 1; }\n}\n";
  assert.equal(analyseHarnessSource(whole).unit, whole);
});

// ----------------------------------------------------------------
// Toolchain absence
// ----------------------------------------------------------------

test("a run with unusable explicit tool paths is rejected, not crashed", async () => {
  const result = await runJavaCases(
    "public class T { public static int f() { return 1; } }",
    "f",
    [{ args: [] }],
    { javacPath: "/nonexistent/javac", javaPath: "/nonexistent/java" },
  );
  assert.equal(result.rejected, true);
  assert.equal(result.rejectionCode, "no-java-toolchain");
});

// ----------------------------------------------------------------
// Execution
// ----------------------------------------------------------------

const SAMPLE = `
public class Sample {
    public static int add(int a, int b) { return a + b; }
    public static String shout(String s) { return s.toUpperCase(); }
    public static int boom(int n) {
        if (n < 0) throw new IllegalArgumentException("negative");
        return n;
    }
    public static double nan() { return Double.NaN; }
    public static String tricky() { return "quote \\" and \\n newline"; }
    public static String pick(int n) { return "int"; }
    public static String pick(String s) { return "string"; }
    public static int maybeLoop(boolean loop) {
        if (loop) { while (true) { } }
        return 7;
    }
    public static long daysBetween(java.util.Date start, java.util.Date end) {
        return (end.getTime() - start.getTime()) / 86400000L;
    }
    public static int yearOf(java.time.LocalDate date) { return date.getYear(); }
    public static int totalLength(java.util.List<String> xs) {
        int total = 0;
        for (String x : xs) total += x.length();
        return total;
    }
    public static int lookup(java.util.Map<String, Integer> m, String key) {
        Integer v = m.get(key);
        return v == null ? -1 : v.intValue();
    }
}

class Counter {
    private int count = 0;
    public int next() { count += 1; return count; }
}
`;

test("a pure Java method executes against supplied inputs", { skip: noJdk }, async () => {
  const result = await runJavaCases(SAMPLE, "add", [
    { id: "adds", assumption: "Assumes two ints add up", args: [2, 3], expected: 5 },
    { id: "adds-wrong", assumption: "Assumes a wrong total", args: [2, 3], expected: 6 },
  ]);
  assert.equal(result.rejected, false);
  assert.equal(result.functionName, "add");
  assert.deepEqual(result.rows.map((r) => r.status), ["held", "broke"]);
  assert.equal(result.rows[1].outcome, "unexpected-output");
  assert.deepEqual(result.summary, { inputs: 2, assumptionsTested: 2, assumptionsHeld: 1 });
});

test("strings, exceptions and NaN cross the boundary faithfully", { skip: noJdk }, async () => {
  const shout = await runJavaSingle(SAMPLE, "shout", ["hi"]);
  assert.equal(shout.status, "held");
  assert.equal(shout.value, "HI");

  const boom = await runJavaSingle(SAMPLE, "boom", [-1]);
  assert.equal(boom.status, "broke");
  assert.equal(boom.outcome, "threw");
  assert.match(boom.output, /threw IllegalArgumentException: negative/);

  const nan = await runJavaCases(SAMPLE, "nan", [{ args: [], expected: NaN }]);
  assert.equal(nan.rows[0].status, "held");
  assert.ok(Number.isNaN(nan.rows[0].value));

  const tricky = await runJavaSingle(SAMPLE, "tricky", []);
  assert.equal(tricky.value, 'quote " and \n newline');
});

test("overloads resolve by the arguments that fit", { skip: noJdk }, async () => {
  const byInt = await runJavaSingle(SAMPLE, "pick", [7]);
  assert.equal(byInt.value, "int");
  const byString = await runJavaSingle(SAMPLE, "pick", ["x"]);
  assert.equal(byString.value, "string");
});

test("an instance method runs on an instance the harness creates", { skip: noJdk }, async () => {
  const row = await runJavaSingle(SAMPLE, "next", []);
  assert.equal(row.status, "held");
  assert.equal(row.value, 1);
});

test("dates, lists and maps marshal from JSON values", { skip: noJdk }, async () => {
  const days = await runJavaSingle(SAMPLE, "daysBetween", [0, 3 * 86400000]);
  assert.equal(days.value, 3);
  const year = await runJavaSingle(SAMPLE, "yearOf", ["2026-12-13"]);
  assert.equal(year.value, 2026);
  const total = await runJavaSingle(SAMPLE, "totalLength", [["ab", "cde"]]);
  assert.equal(total.value, 5);
  const found = await runJavaSingle(SAMPLE, "lookup", [{ a: 41, b: 42 }, "b"]);
  assert.equal(found.value, 42);
});

test("a case that cannot become the declared types is could-not-run", { skip: noJdk }, async () => {
  const result = await runJavaCases(SAMPLE, "add", [
    { id: "fits", assumption: "Assumes ints add", args: [1, 2], expected: 3 },
    { id: "string-arg", assumption: "Assumes ints add", args: ["x", 2] },
    { id: "null-arg", assumption: "Assumes ints add", args: [null, 2] },
    { id: "decimal-arg", assumption: "Assumes ints add", args: [1.5, 2] },
  ]);
  assert.deepEqual(
    result.rows.map((r) => r.outcome),
    ["returned", "could-not-run", "could-not-run", "could-not-run"],
  );
  assert.equal(result.rows[1].status, "rejected");
  assert.equal(result.rows[1].rejectionCode, "type-mismatch");
  // Could-not-run rows are inputs, but they test nothing: the
  // assumption's counts rest on the one case that actually ran.
  assert.deepEqual(result.summary, { inputs: 4, assumptionsTested: 1, assumptionsHeld: 1 });
});

test("a case past the time limit lands as timed out and the run goes on", { skip: noJdk }, async () => {
  const result = await runJavaCases(
    SAMPLE,
    "maybeLoop",
    [
      { id: "loops", args: [true] },
      { id: "returns", args: [false], expected: 7 },
    ],
    { timeoutMs: 300 },
  );
  assert.equal(result.rows[0].status, "broke");
  assert.equal(result.rows[0].outcome, "timed-out");
  assert.equal(result.rows[1].status, "held");
});

test("a source that does not compile rejects the function with the reason", { skip: noJdk }, async () => {
  const result = await runJavaCases(
    "public class Broken { public static int f() { return missing; } }",
    "f",
    [{ args: [] }],
  );
  assert.equal(result.rejected, true);
  assert.equal(result.rejectionCode, "compile-failed");
  assert.match(result.rejectionReason, /did not compile/);
});

test("a method that is not in the source rejects the function", { skip: noJdk }, async () => {
  const result = await runJavaCases(SAMPLE, "notThere", [{ args: [] }]);
  assert.equal(result.rejected, true);
  assert.equal(result.rejectionCode, "method-not-found");
});

test("a bare method source runs through the generated wrapper class", { skip: noJdk }, async () => {
  const row = await runJavaSingle(
    "public static int twice(int n) { return n * 2; }",
    "twice",
    [21],
    {},
  );
  assert.equal(row.status, "held");
  assert.equal(row.value, 42);
});

// ----------------------------------------------------------------
// The locked corpus, reproduced through the harness
// ----------------------------------------------------------------

const CORPUS = `
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.TreeSet;

public class BenchmarkFunctions {

    public static String getInitials(String fullName) {
        String[] parts = fullName.trim().split(" ");
        return "" + Character.toUpperCase(parts[0].charAt(0))
                + Character.toUpperCase(parts[1].charAt(0));
    }

    public static int countWords(String text) {
        return text.split(" ").length;
    }

    public static boolean isLeapYear(int year) {
        return year % 4 == 0;
    }

    public static int averageInts(int[] numbers) {
        int total = 0;
        for (int n : numbers) {
            total += n;
        }
        return total / numbers.length;
    }

    public static int findMax(int[] numbers) {
        int max = 0;
        for (int n : numbers) {
            if (n > max) {
                max = n;
            }
        }
        return max;
    }

    public static double median(int[] numbers) {
        int mid = numbers.length / 2;
        return numbers[mid];
    }

    public static int[] sortDescending(int[] numbers) {
        Arrays.sort(numbers);
        for (int i = 0; i < numbers.length / 2; i++) {
            int tmp = numbers[i];
            numbers[i] = numbers[numbers.length - 1 - i];
            numbers[numbers.length - 1 - i] = tmp;
        }
        return numbers;
    }

    public static List<String> uniqueInOrder(String[] values) {
        return new ArrayList<>(new TreeSet<>(Arrays.asList(values)));
    }

    public static long sumArray(int[] numbers) {
        long total = 0;
        for (int n : numbers) {
            total += n;
        }
        return total;
    }

    public static int gcd(int a, int b) {
        a = Math.abs(a);
        b = Math.abs(b);
        while (b != 0) {
            int remainder = a % b;
            a = b;
            b = remainder;
        }
        return a;
    }

    public static int clamp(int value, int min, int max) {
        if (value < min) {
            return min;
        }
        if (value > max) {
            return max;
        }
        return value;
    }

    public static long factorialExact(int n) {
        long result = 1;
        for (int i = 2; i <= n; i++) {
            result *= i;
        }
        return result;
    }
}
`;

test("the locked corpus outcomes reproduce through the harness", { skip: noJdk }, async () => {
  // Buggy methods: the recorded wrong behaviour, exactly.
  const initials = await runJavaCases(CORPUS, "getInitials", [
    { args: ["Ada Lovelace"], expected: "AL" },
    { args: ["Madonna"] },
  ]);
  assert.equal(initials.rows[0].status, "held");
  assert.equal(initials.rows[1].outcome, "threw");
  assert.match(initials.rows[1].output, /ArrayIndexOutOfBoundsException/);

  const words = await runJavaCases(CORPUS, "countWords", [
    { args: [""], expected: 1 },
    { args: ["hello  world"], expected: 3 },
    { args: ["one two three"], expected: 3 },
  ]);
  assert.deepEqual(words.rows.map((r) => r.status), ["held", "held", "held"]);

  const leap = await runJavaCases(CORPUS, "isLeapYear", [
    { args: [1900], expected: true },
    { args: [2024], expected: true },
    { args: [2023], expected: false },
  ]);
  assert.deepEqual(leap.rows.map((r) => r.status), ["held", "held", "held"]);

  const average = await runJavaCases(CORPUS, "averageInts", [
    { args: [[2147483647, 2147483647]], expected: -1 },
    { args: [[]] },
  ]);
  assert.equal(average.rows[0].status, "held");
  assert.equal(average.rows[1].outcome, "threw");
  assert.match(average.rows[1].output, /ArithmeticException/);

  const max = await runJavaSingle(CORPUS, "findMax", [[-5, -2, -9]]);
  assert.equal(max.value, 0);

  const median = await runJavaCases(CORPUS, "median", [
    { args: [[3, 1, 2]], expected: 1 },
    { args: [[1, 2, 3, 4]], expected: 3 },
  ]);
  assert.deepEqual(median.rows.map((r) => r.status), ["held", "held"]);

  const sorted = await runJavaSingle(CORPUS, "sortDescending", [[3, 1, 2]]);
  assert.deepEqual(sorted.value, [3, 2, 1]);

  const unique = await runJavaSingle(CORPUS, "uniqueInOrder", [["banana", "apple", "banana"]]);
  assert.deepEqual(unique.value, ["apple", "banana"]);

  // Clean controls: documented behaviour, including a long that
  // only crosses the boundary faithfully as a bigint.
  const gcd = await runJavaSingle(CORPUS, "gcd", [12, 18]);
  assert.equal(gcd.value, 6);
  const clamped = await runJavaSingle(CORPUS, "clamp", [15, 0, 10]);
  assert.equal(clamped.value, 10);
  const sum = await runJavaSingle(CORPUS, "sumArray", [[2147483647, 2147483647]]);
  assert.equal(sum.value, 4294967294);
  const factorial = await runJavaCases(CORPUS, "factorialExact", [
    { args: [20], expected: 2432902008176640000n },
    { args: [0], expected: 1 },
  ]);
  assert.deepEqual(factorial.rows.map((r) => r.status), ["held", "held"]);
  assert.equal(factorial.rows[0].value, 2432902008176640000n);
});
