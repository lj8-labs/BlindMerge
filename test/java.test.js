// Java harness runner tests. Run with: npm test
//
// The harness needs a JDK (javac and java). On a machine without
// one, the execution tests skip and only the source-shape tests
// run, so the suite stays green everywhere; on a machine with a
// JDK (this one via BLINDMERGE_JAVA_HOME, the scan workflow via
// its setup-java step) every test runs for real.
//
// The corpus fixture below copies methods verbatim from the
// locked Java benchmark corpus
// (~/workspace/blindmerge/benchmark/java/BenchmarkFunctions.java)
// and asserts the outcomes the corpus records for them: the buggy
// methods reproduce their recorded wrong behaviour through the
// harness, and the clean controls behave as documented.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  analyseJavaSource,
  findJavaToolchain,
  runJavaCases,
  runJavaSingle,
} from "../src/runner/java.js";

const toolchain = await findJavaToolchain();
const noJdk = toolchain ? false : "no JDK (javac and java) found on this machine";

// ----------------------------------------------------------------
// Source shape (no JDK needed)
// ----------------------------------------------------------------

test("analyseJavaSource reads the package and the public type", () => {
  const shape = analyseJavaSource(
    "package dev.example;\n\npublic class Widget {\n  public static int f() { return 1; }\n}\n",
  );
  assert.equal(shape.packageName, "dev.example");
  assert.equal(shape.fileName, "Widget.java");
  assert.deepEqual(shape.classNames, ["dev.example.Widget"]);
});

test("analyseJavaSource wraps a bare method in a generated class", () => {
  const shape = analyseJavaSource("public static int twice(int n) { return n * 2; }");
  assert.equal(shape.packageName, null);
  assert.equal(shape.fileName, "BlindMergeTarget.java");
  assert.deepEqual(shape.classNames, ["BlindMergeTarget"]);
  assert.match(shape.unit, /public class BlindMergeTarget \{/);
  assert.match(shape.unit, /twice/);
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
