// C# discovery and purity screen tests. Run with: npm test
//
// The C# stages (src/parser/csharp.js, src/runner/purity-csharp.js,
// src/discovery/csharp.js) find C# methods on the C# parse tree
// and screen them for purity, mirroring the Python and Java
// stages' shapes and accounting. These tests pin the grammar
// loading under the installed tree-sitter runtime, the parser's
// comment handling and parse-error policy, the screen's rules
// (including the places a parse-tree screen answers differently
// from a text screen: comments and string contents are never
// read as code), discovery's eligibility classification
// (class-level state, receiver mutation, input mutation, with
// the locked C# benchmark corpus's one input-mutating method as
// a fixture), and the tree walk's accounting.

import { test } from "node:test";
import assert from "node:assert/strict";

import { parseCSharp, stripCSharpComments, functionParseErrorCSharp } from "../src/parser/csharp.js";
import { PARSE_ERROR_REASON } from "../src/parser/parse.js";
import { analyseCSharpSource, checkCSharpPurity } from "../src/runner/purity-csharp.js";
import {
  classifyCSharpPath,
  discoverCSharpInSource,
  discoverCSharpInTree,
} from "../src/discovery/csharp.js";
import {
  CSHARP_EXTENSIONS,
  csharpAdapter,
  screenCSharp,
} from "../src/language/csharp.js";
import { extractCSharpAssumptions } from "../src/extractor/extract-csharp.js";
import { adapterForFile, adapterForId, registeredAdapters } from "../src/language/adapter.js";

// ---------------------------------------------------------------------------
// Parser: grammar loading, comments, parse errors
// ---------------------------------------------------------------------------

test("the C# grammar loads and parses under the installed tree-sitter runtime", () => {
  // tree-sitter-c-sharp 0.24.0 declares a peer range of
  // tree-sitter ^0.25.0, which the installed runtime satisfies,
  // so a strict install resolves it with no legacy peer
  // handling. This test is the evidence that route rests on: the
  // grammar loads into the installed runtime and parses
  // generics, records, file-scoped namespaces and attributes
  // with no error nodes.
  const source =
    "using System.Collections.Generic;\n" +
    "namespace App;\n" +
    "public class Box<T> {\n" +
    "    private readonly List<T> values;\n" +
    "    public Box(List<T> values) { this.values = values; }\n" +
    "    [Obsolete] public override string ToString() { return \"box\"; }\n" +
    "}\n" +
    "public record Point(int X, int Y);\n";
  const tree = parseCSharp(source);
  assert.equal(tree.rootNode.type, "compilation_unit");
  assert.equal(tree.rootNode.hasError, false);
});

test("stripCSharpComments replaces each comment with a space and leaves string contents alone", () => {
  const source =
    "public class A {\n    // greeting\n    static string S() { return \"a//b\"; } /* tail */\n}\n";
  const stripped = stripCSharpComments(source);
  assert.ok(!stripped.includes("greeting"));
  assert.ok(!stripped.includes("tail"));
  assert.ok(stripped.includes('"a//b"'), "a // inside a string is not a comment");
  assert.ok(stripped.includes("static string S()"));
  assert.equal(parseCSharp(stripped).rootNode.hasError, false);
  const plain = "public class A {\n    static int F() { return 1; }\n}\n";
  assert.equal(stripCSharpComments(plain), plain);
});

test("functionParseErrorCSharp turns a broken method away and passes a clean one", () => {
  assert.equal(functionParseErrorCSharp("public static int Broken(int x) { return x + ; }"), PARSE_ERROR_REASON);
  assert.equal(functionParseErrorCSharp("public static int Fine(int x) { return x; }"), null);
  assert.equal(functionParseErrorCSharp(""), null);
});

// ---------------------------------------------------------------------------
// Screen: shapes
// ---------------------------------------------------------------------------

test("analyseCSharpSource reads method shapes and refuses the shapes it cannot lift out", () => {
  assert.deepEqual(analyseCSharpSource("public static int Add(int a, int b) { return a + b; }"), {
    ok: true,
    name: "Add",
    kind: "declaration",
  });
  assert.deepEqual(analyseCSharpSource("public static int Twice(int x) => x * 2;"), {
    ok: true,
    name: "Twice",
    kind: "declaration",
  });
  assert.deepEqual(analyseCSharpSource("void Add(string item) { items.Add(item); }"), {
    ok: true,
    name: "Add",
    kind: "declaration",
  });
  // A constructor creates an object; it is not a method.
  assert.equal(analyseCSharpSource("public Box(int x) { this.x = x; }").ok, false);
  assert.equal(analyseCSharpSource("public Box(int x) { this.x = x; }").code, "unsupported-shape");
  // A method with no body has nothing to run.
  assert.equal(analyseCSharpSource("public abstract int Value();").code, "unsupported-shape");
  assert.equal(analyseCSharpSource("private int count;").code, "unsupported-shape");
  assert.equal(analyseCSharpSource("").code, "empty-source");
});

// ---------------------------------------------------------------------------
// Screen: rules
// ---------------------------------------------------------------------------

test("checkCSharpPurity passes plain pure methods and the recorded allowances", () => {
  const clean = checkCSharpPurity("public static int Add(int a, int b) { return a + b; }");
  assert.equal(clean.ok, true);
  assert.equal(clean.name, "Add");
  assert.equal(clean.kind, "declaration");
  // Pure Math members are the framework's pure reaches.
  assert.equal(checkCSharpPurity("static double R(double x) { return Math.Round(x * 100) / 100.0; }").ok, true);
  // Building a path value touches no file (the Java screen's
  // path allowance, mirrored): FileInfo values and Path.Combine
  // are values, not file access.
  assert.equal(checkCSharpPurity("static string N(string p) { return new System.IO.FileInfo(p).Name; }").ok, true);
  assert.equal(checkCSharpPurity("static string N(string a, string b) { return System.IO.Path.Combine(a, b); }").ok, true);
  // The parse-tree screen reads constructs, not text: a comment
  // or a string that mentions a covered construct is not one.
  assert.equal(checkCSharpPurity("static int F() { // Console.WriteLine(1)\n return 1; }").ok, true);
  assert.equal(checkCSharpPurity('static string F() { return "Console.WriteLine"; }').ok, true);
});

test("checkCSharpPurity turns away the covered constructs, each under its rule code", () => {
  const cases = [
    // The Python screen's async and generator rules, mirrored:
    // the shape reads, and the screen refuses in checkCSharpPurity.
    ["static async System.Threading.Tasks.Task<int> F() { return 1; }", "async-function"],
    ["static System.Collections.Generic.IEnumerable<int> F() { yield return 1; }", "generator-function"],
    ["static double F() { return new System.Random().NextDouble(); }", "uses-randomness"],
    ["static string F() { return System.Guid.NewGuid().ToString(); }", "uses-randomness"],
    ["static long F() { return System.DateTime.Now.Ticks; }", "reads-the-clock"],
    ["static string F() { return System.DateTime.UtcNow.ToString(); }", "reads-the-clock"],
    ["static long F() { return System.Environment.TickCount; }", "reads-the-clock"],
    ["static void F() { System.Threading.Thread.Sleep(1); }", "uses-timers"],
    ["static object F() { return new System.Net.Http.HttpClient(); }", "uses-network"],
    ["static string F() { return System.Environment.GetEnvironmentVariable(\"HOME\"); }", "reads-the-environment"],
    ["static string F(string p) { return System.IO.File.ReadAllText(p); }", "touches-filesystem"],
    ["static object F() { return new System.IO.FileStream(\"x\", System.IO.FileMode.Open); }", "touches-filesystem"],
    ["static object F() { return System.Reflection.Assembly.Load(\"x\"); }", "loads-code"],
    ["static void F() { System.Console.WriteLine(\"x\"); }", "writes-output"],
    ["static string F() { return System.Console.ReadLine(); }", "reads-input"],
    ["static void F() { System.Environment.SetEnvironmentVariable(\"A\", \"B\"); }", "touches-shared-state"],
    ["static System.Type F(object x) { return x.GetType(); }", "climbs-prototype-chain"],
  ];
  for (const [source, code] of cases) {
    const verdict = checkCSharpPurity(source);
    assert.equal(verdict.ok, false, source);
    assert.equal(verdict.code, code, source);
  }
});

// ---------------------------------------------------------------------------
// Path classification
// ---------------------------------------------------------------------------

test("classifyCSharpPath sorts paths into the shared buckets with C# conventions", () => {
  assert.equal(classifyCSharpPath("src/App/Program.cs"), null);
  assert.equal(classifyCSharpPath("third_party/lib/Foo.cs"), "dependency code");
  assert.equal(classifyCSharpPath("packages/Foo.1.0/Foo.cs"), "dependency code");
  assert.equal(classifyCSharpPath("repo/.git/Foo.cs"), "not source");
  assert.equal(classifyCSharpPath("src/App/bin/Debug/Foo.cs"), "generated/vendored");
  assert.equal(classifyCSharpPath("src/App/obj/Foo.cs"), "generated/vendored");
  assert.equal(classifyCSharpPath("src/App/Form1.designer.cs"), "generated/vendored");
  assert.equal(classifyCSharpPath("src/App/Model.g.cs"), "generated/vendored");
  assert.equal(classifyCSharpPath("test/App.Tests/Foo.cs"), "test file (out of v1 scan scope)");
  assert.equal(classifyCSharpPath("src/App.Tests/Foo.cs"), "test file (out of v1 scan scope)");
  assert.equal(classifyCSharpPath("src/FooTest.cs"), "test file (out of v1 scan scope)");
  assert.equal(classifyCSharpPath("src/TestFoo.cs"), "test file (out of v1 scan scope)");
  assert.equal(classifyCSharpPath("src/FooTests.cs"), "test file (out of v1 scan scope)");
  assert.equal(classifyCSharpPath("src/FooTestCase.cs"), "test file (out of v1 scan scope)");
  assert.equal(classifyCSharpPath("src/App.py"), "not C#");
  assert.equal(classifyCSharpPath(""), "not source");
});

// ---------------------------------------------------------------------------
// Discovery in one source
// ---------------------------------------------------------------------------

test("discoverCSharpInSource finds methods with kinds, lines and the public exported rule", () => {
  const source =
    "public class Maths {\n" +
    "    public static int Add(int a, int b) { return a + b; }\n" +
    "    private static int Hidden(int x) { return x; }\n" +
    "    public int Twice(int x) { return x * 2; }\n" +
    "}\n";
  const found = discoverCSharpInSource("src/App/Maths.cs", source);
  assert.equal(found.functions.length, 3);
  const [add, hidden, twice] = found.functions;
  assert.equal(add.name, "Add");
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

// The locked C# benchmark corpus
// (~/workspace/blindmerge/benchmark/csharp/BenchmarkFunctions.cs),
// copied verbatim below: all thirty-eight methods in the
// corpus's own class (the corpus file's own header comment is
// the one part not copied). The corpus's ground truth lists exactly
// one input mutation among them: SortDescending, whose doc
// comment promises the original array is left unchanged while
// the code sorts it in place with Array.Sort and Array.Reverse.
const CORPUS_SOURCE = `using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

public static class BenchmarkFunctions
{
    // ------------------------------------------------------------------
    // Buggy 1. GetInitials
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns a person's initials from their name.
    /// Example: GetInitials("Ada Lovelace") returns "AL".
    /// Also works for a single first name: GetInitials("Ada") returns "A".
    /// </summary>
    public static string GetInitials(string fullName)
    {
        string[] parts = fullName.Trim().Split(' ');
        return "" + char.ToUpper(parts[0][0]) + char.ToUpper(parts[1][0]);
    }

    // ------------------------------------------------------------------
    // Buggy 2. CountWords
    // ------------------------------------------------------------------

    /// <summary>
    /// Counts the words in a piece of text.
    /// Empty text has 0 words.
    /// </summary>
    public static int CountWords(string text)
    {
        return text.Split(' ').Length;
    }

    // ------------------------------------------------------------------
    // Buggy 3. Truncate
    // ------------------------------------------------------------------

    /// <summary>
    /// Truncates text to at most maxLength characters.
    /// Text that already fits is returned unchanged.
    /// </summary>
    public static string Truncate(string text, int maxLength)
    {
        if (text.Length <= maxLength)
        {
            return text;
        }
        return text.Substring(0, maxLength);
    }

    // ------------------------------------------------------------------
    // Buggy 4. GetFileExtension
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns a file's extension without the dot.
    /// Returns an empty string when the file has no extension.
    /// </summary>
    public static string GetFileExtension(string filename)
    {
        return filename.Substring(filename.IndexOf('.') + 1);
    }

    // ------------------------------------------------------------------
    // Buggy 5. EmailDomain
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns the domain part of an email address, after the "@".
    /// Returns an empty string when the address contains no "@".
    /// </summary>
    public static string EmailDomain(string email)
    {
        return email.Substring(email.IndexOf('@') + 1);
    }

    // ------------------------------------------------------------------
    // Buggy 6. IsAllDigits
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns true when every character of the string is an ASCII
    /// digit (0 to 9). The empty string returns false.
    /// </summary>
    public static bool IsAllDigits(string text)
    {
        if (text.Length == 0)
        {
            return false;
        }
        for (int i = 0; i < text.Length; i++)
        {
            if (!char.IsDigit(text[i]))
            {
                return false;
            }
        }
        return true;
    }

    // ------------------------------------------------------------------
    // Buggy 7. IsLeapYear
    // ------------------------------------------------------------------

    /// <summary>Returns true if the given year is a leap year.</summary>
    public static bool IsLeapYear(int year)
    {
        return year % 4 == 0;
    }

    // ------------------------------------------------------------------
    // Buggy 8. AverageInts
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns the average of a list of integers.
    /// Returns 0 for an empty list.
    /// </summary>
    public static int AverageInts(int[] numbers)
    {
        int total = 0;
        foreach (int n in numbers)
        {
            total += n;
        }
        return total / numbers.Length;
    }

    // ------------------------------------------------------------------
    // Buggy 9. IsOdd
    // ------------------------------------------------------------------

    /// <summary>Returns true when n is an odd number.</summary>
    public static bool IsOdd(int n)
    {
        return n % 2 == 1;
    }

    // ------------------------------------------------------------------
    // Buggy 10. FindMax
    // ------------------------------------------------------------------

    /// <summary>Returns the largest number in the array.</summary>
    public static int FindMax(int[] numbers)
    {
        int max = 0;
        foreach (int n in numbers)
        {
            if (n > max)
            {
                max = n;
            }
        }
        return max;
    }

    // ------------------------------------------------------------------
    // Buggy 11. Median
    // ------------------------------------------------------------------

    /// <summary>Returns the median of a list of numbers.</summary>
    public static double Median(int[] numbers)
    {
        int mid = numbers.Length / 2;
        return numbers[mid];
    }

    // ------------------------------------------------------------------
    // Buggy 12. FactorialInt
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns n factorial (n!) as an int.
    /// Documented as exact for every n from 0 to 20.
    /// </summary>
    public static int FactorialInt(int n)
    {
        int result = 1;
        for (int i = 2; i <= n; i++)
        {
            result *= i;
        }
        return result;
    }

    // ------------------------------------------------------------------
    // Buggy 13. CelsiusToFahrenheit
    // ------------------------------------------------------------------

    /// <summary>Converts a temperature in Celsius to Fahrenheit.</summary>
    public static double CelsiusToFahrenheit(int celsius)
    {
        return celsius * 9 / 5 + 32;
    }

    // ------------------------------------------------------------------
    // Buggy 14. RoundPrice
    // ------------------------------------------------------------------

    /// <summary>Rounds an amount to two decimal places (nearest penny).</summary>
    public static double RoundPrice(double amount)
    {
        return Math.Round(amount * 100) / 100.0;
    }

    // ------------------------------------------------------------------
    // Buggy 15. PercentOf
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns part as a whole-number percentage of total.
    /// Example: PercentOf(1, 4) returns 25.
    /// </summary>
    public static int PercentOf(int part, int total)
    {
        return part / total * 100;
    }

    // ------------------------------------------------------------------
    // Buggy 16. IsPrime
    // ------------------------------------------------------------------

    /// <summary>Returns true when n is a prime number.</summary>
    public static bool IsPrime(int n)
    {
        for (int i = 2; i <= 3; i++)
        {
            if (n % i == 0)
            {
                return n == i;
            }
        }
        return true;
    }

    // ------------------------------------------------------------------
    // Buggy 17. CalculateAge
    // ------------------------------------------------------------------

    /// <summary>Returns a person's age in whole years on the given date.</summary>
    public static int CalculateAge(DateTime dateOfBirth, DateTime today)
    {
        return today.Year - dateOfBirth.Year;
    }

    // ------------------------------------------------------------------
    // Buggy 18. AddOneMonth
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns a new DateTime one calendar month after the given date,
    /// clamped to the end of the target month when that month is
    /// shorter.
    /// </summary>
    public static DateTime AddOneMonth(DateTime date)
    {
        return new DateTime(date.Year, date.Month + 1, date.Day);
    }

    // ------------------------------------------------------------------
    // Buggy 19. DaysBetween
    // ------------------------------------------------------------------

    /// <summary>Returns the whole number of calendar days between two dates.</summary>
    public static long DaysBetween(DateTime startDate, DateTime endDate)
    {
        return (long)(endDate - startDate).TotalDays;
    }

    // ------------------------------------------------------------------
    // Buggy 20. FormatDate
    // ------------------------------------------------------------------

    /// <summary>
    /// Formats a date as "YYYY-MM-DD".
    /// Example: 15 January 2026 formats as "2026-01-15".
    /// </summary>
    public static string FormatDate(DateTime date)
    {
        return $"{date.Year}-{date.Month - 1:D2}-{date.Day:D2}";
    }

    // ------------------------------------------------------------------
    // Buggy 21. SortDescending
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns a new array with the numbers sorted from largest to
    /// smallest. The original array is left unchanged.
    /// </summary>
    public static int[] SortDescending(int[] numbers)
    {
        Array.Sort(numbers);
        Array.Reverse(numbers);
        return numbers;
    }

    // ------------------------------------------------------------------
    // Buggy 22. UniqueInOrder
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns the unique values from an array, in the order they
    /// first appear.
    /// </summary>
    public static List<string> UniqueInOrder(string[] values)
    {
        return new SortedSet<string>(values).ToList();
    }

    // ------------------------------------------------------------------
    // Buggy 23. RoundToNearestInt
    // ------------------------------------------------------------------

    /// <summary>
    /// Rounds a value to the nearest whole number.
    /// Example: RoundToNearestInt(2.7) returns 3.
    /// </summary>
    public static int RoundToNearestInt(double value)
    {
        return (int)value;
    }

    // ------------------------------------------------------------------
    // Buggy 24. GetLast
    // ------------------------------------------------------------------

    /// <summary>Returns the last element of the array.</summary>
    public static int GetLast(int[] numbers)
    {
        return numbers[numbers.Length];
    }

    // ------------------------------------------------------------------
    // Buggy 25. ParseNumbers
    // ------------------------------------------------------------------

    /// <summary>
    /// Converts an array of numeric strings to an array of doubles.
    /// Example: ParseNumbers(new string[]{"10", "1.5"}) returns
    /// {10.0, 1.5}.
    /// </summary>
    public static double[] ParseNumbers(string[] strings)
    {
        double[] result = new double[strings.Length];
        for (int i = 0; i < strings.Length; i++)
        {
            result[i] = int.Parse(strings[i]);
        }
        return result;
    }

    // ------------------------------------------------------------------
    // Buggy 26. LengthWithoutSpaces
    // ------------------------------------------------------------------

    /// <summary>
    /// Returns the number of characters in the text, not counting
    /// any whitespace characters.
    /// </summary>
    public static int LengthWithoutSpaces(string text)
    {
        return text.Replace(" ", "").Length;
    }

    // ==================================================================
    // Verified-clean controls (C1 to C12). No bugs are listed for
    // these in benchmark.md; they exist to measure false positives.
    // ==================================================================

    /// <summary>C1. Returns true when n is even.</summary>
    public static bool IsEven(int n)
    {
        return n % 2 == 0;
    }

    /// <summary>C2. Returns the sum of the array as a long. Empty array: 0.</summary>
    public static long SumArray(int[] numbers)
    {
        long total = 0;
        foreach (int n in numbers)
        {
            total += n;
        }
        return total;
    }

    /// <summary>C3. Counts the vowels (a, e, i, o, u, either case) in text.</summary>
    public static int CountVowels(string text)
    {
        int count = 0;
        for (int i = 0; i < text.Length; i++)
        {
            char c = char.ToLower(text[i]);
            if (c == 'a' || c == 'e' || c == 'i' || c == 'o' || c == 'u')
            {
                count++;
            }
        }
        return count;
    }

    /// <summary>
    /// C4. Returns the text reversed, keeping combined characters
    /// (such as emoji) whole. Empty string stays empty.
    /// </summary>
    public static string ReverseString(string text)
    {
        var elements = new List<string>();
        TextElementEnumerator enumerator = StringInfo.GetTextElementEnumerator(text);
        while (enumerator.MoveNext())
        {
            elements.Add(enumerator.GetTextElement());
        }
        elements.Reverse();
        return string.Concat(elements);
    }

    /// <summary>C5. Counts how many times target occurs in text.</summary>
    public static int CountChar(string text, char target)
    {
        int count = 0;
        for (int i = 0; i < text.Length; i++)
        {
            if (text[i] == target)
            {
                count++;
            }
        }
        return count;
    }

    /// <summary>
    /// C6. Returns true when the text reads the same forwards and
    /// backwards (case-sensitive). Empty and single-character strings
    /// are palindromes.
    /// </summary>
    public static bool IsPalindrome(string text)
    {
        int left = 0;
        int right = text.Length - 1;
        while (left < right)
        {
            if (text[left] != text[right])
            {
                return false;
            }
            left++;
            right--;
        }
        return true;
    }

    /// <summary>
    /// C7. Returns the greatest common divisor of a and b, always
    /// non-negative. Gcd(0, 0) is 0.
    /// </summary>
    public static int Gcd(int a, int b)
    {
        a = Math.Abs(a);
        b = Math.Abs(b);
        while (b != 0)
        {
            int remainder = a % b;
            a = b;
            b = remainder;
        }
        return a;
    }

    /// <summary>C8. Clamps value into the inclusive range [min, max].</summary>
    public static int Clamp(int value, int min, int max)
    {
        if (value < min)
        {
            return min;
        }
        if (value > max)
        {
            return max;
        }
        return value;
    }

    /// <summary>
    /// C9. Returns the number of decimal digits in n, ignoring any
    /// minus sign. Zero has 1 digit.
    /// </summary>
    public static int CountDigits(int n)
    {
        long value = Math.Abs((long)n);
        int digits = 1;
        while (value >= 10)
        {
            value /= 10;
            digits++;
        }
        return digits;
    }

    /// <summary>
    /// C10. Returns n factorial (n!) as a long, exact for every n
    /// from 0 to 20.
    /// </summary>
    public static long FactorialExact(int n)
    {
        long result = 1;
        for (int i = 2; i <= n; i++)
        {
            result *= i;
        }
        return result;
    }

    /// <summary>
    /// C11. Joins the parts with commas. An empty array returns an
    /// empty string; a single part returns that part.
    /// </summary>
    public static string JoinWithComma(string[] parts)
    {
        return string.Join(",", parts);
    }

    /// <summary>
    /// C12. Returns the index of target in the array, or -1 when it
    /// is not present.
    /// </summary>
    public static int LinearSearch(int[] numbers, int target)
    {
        for (int i = 0; i < numbers.Length; i++)
        {
            if (numbers[i] == target)
            {
                return i;
            }
        }
        return -1;
    }
}`;

test("discoverCSharpInSource classifies the locked corpus's methods by their recorded behaviour", () => {
  const found = discoverCSharpInSource("src/BenchmarkFunctions.cs", CORPUS_SOURCE);
  assert.equal(found.functions.length, 38);
  const ineligible = found.functions.filter((fn) => !fn.eligible);
  assert.equal(ineligible.length, 1);
  assert.equal(ineligible[0].name, "SortDescending");
  assert.equal(ineligible[0].reason, "Mutates its input argument (numbers)");
  for (const fn of found.functions) {
    assert.equal(fn.exported, true, fn.name);
    assert.equal(fn.kind, "declaration", fn.name);
  }
});

test("discoverCSharpInSource slices carry the XML doc comment, so contract-driven claims fire", () => {
  // The card 183 gate defect: the per-function slice used to
  // start at the method declaration and drop the preceding XML
  // doc comment, so the extractor's contract-driven rules could
  // never fire on a discovered function. These four corpus
  // claims are the ones the gate found missing through the
  // adapter; each must now fire from the discovery slice alone.
  const found = discoverCSharpInSource("src/BenchmarkFunctions.cs", CORPUS_SOURCE, {
    includeSource: true,
  });
  const contractClaims = [
    ["IsAllDigits", "non-ascii-digits"],
    ["CalculateAge", "birthday-boundary"],
    ["UniqueInOrder", "sorted-not-first-appearance"],
    ["LengthWithoutSpaces", "non-space-whitespace"],
  ];
  for (const [name, inputClass] of contractClaims) {
    const fn = found.functions.find((candidate) => candidate.name === name);
    assert.ok(fn.source.startsWith("///"), `${name} slice starts with its doc comment`);
    const result = extractCSharpAssumptions(fn.source);
    assert.equal(result.testable, true, name);
    assert.ok(
      result.assumptions.some((assumption) => assumption.inputClass === inputClass),
      `${name}/${inputClass} fires from the discovery slice`,
    );
  }
});

test("discoverCSharpInSource does not pull unrelated preceding text into a slice", () => {
  const source = `public class M {
    /// <summary>Doc for A.</summary>
    public static int A() { return 1; }
    // a plain comment, not a doc comment
    public static int B() { return 2; }
    /// <summary>Doc for C, attached to the field below.</summary>
    private static int helper = 3;
    public static int C() { return helper; }
  }`;
  const found = discoverCSharpInSource("src/App/M.cs", source, { includeSource: true });
  const a = found.functions.find((fn) => fn.name === "A");
  assert.ok(a.source.startsWith("///"), a.source);
  const b = found.functions.find((fn) => fn.name === "B");
  assert.ok(!b.source.startsWith("//"), b.source);
  const c = found.functions.find((fn) => fn.name === "C");
  assert.ok(!c.source.includes("Doc for C"), c.source);
});

test("discoverCSharpInSource classifies input-mutating shapes as ineligible", () => {
  const wrap = (body) =>
    "public class M {\n    " + body + "\n}\n";
  const cases = [
    ["public static void F(int[] numbers) { numbers[0] = 1; }", "numbers"],
    ["public static void F(int[] counts) { counts[0] += 1; }", "counts"],
    ["public static void F(System.Collections.Generic.List<string> items, string x) { items.Add(x); }", "items"],
    ["public static void F(Config cfg) { cfg.Mode = 1; }", "cfg"],
    ["public static void F(int[] items) { System.Array.Sort(items); }", "items"],
    ["public static void F(int[] src, int[] dst) { System.Array.Copy(src, dst, 3); }", "dst"],
    ["public static void F(System.Collections.Generic.List<string> items, string x) { System.Collections.Generic.List<string> copy = items; copy.Add(x); }", "items"],
    // A ref parameter is the caller's variable: rebinding it is
    // input mutation, the recorded difference from Java.
    ["public static void F(ref int x) { x = x + 1; }", "x"],
  ];
  for (const [body, param] of cases) {
    const found = discoverCSharpInSource("src/App/M.cs", wrap(body));
    assert.equal(found.functions.length, 1, body);
    assert.equal(found.functions[0].eligible, false, body);
    assert.equal(found.functions[0].reason, `Mutates its input argument (${param})`, body);
  }
  // Rebinding a plain parameter's own name is not visible to the
  // caller in C# (pass by value), so it stays eligible.
  const rebound = discoverCSharpInSource(
    "src/App/M.cs",
    wrap("public static int F(int a) { a = a + 1; return a; }"),
  );
  assert.equal(rebound.functions[0].eligible, true);
});

test("discoverCSharpInSource applies the class-level state extension in both directions", () => {
  const wrap = (members) => "public class M {\n" + members + "\n}\n";
  const read = discoverCSharpInSource(
    "src/App/M.cs",
    wrap("    private static int total = 0;\n    public static int Read() { return total; }"),
  );
  assert.equal(read.functions[0].eligible, false);
  assert.equal(
    read.functions[0].reason,
    "Reads class-level state (total) that can change between calls",
  );
  const write = discoverCSharpInSource(
    "src/App/M.cs",
    wrap("    private static int total = 0;\n    public static void Bump() { total = total + 1; }"),
  );
  assert.equal(write.functions[0].eligible, false);
  assert.equal(write.functions[0].reason, "Mutates class-level state (total)");
  const mutateReadonly = discoverCSharpInSource(
    "src/App/M.cs",
    wrap(
      "    private static readonly System.Collections.Generic.List<string> CACHE = new System.Collections.Generic.List<string>();\n" +
        "    public static void Add(string s) { CACHE.Add(s); }",
    ),
  );
  assert.equal(mutateReadonly.functions[0].eligible, false);
  assert.equal(mutateReadonly.functions[0].reason, "Mutates class-level state (CACHE)");
  // A readonly field holding a plain literal cannot change
  // between calls, and a const field is fixed by the language,
  // so reading either is not state.
  const literal = discoverCSharpInSource(
    "src/App/M.cs",
    wrap("    private static readonly int LIMIT = 10;\n    public static int Cap(int x) { return System.Math.Min(x, LIMIT); }"),
  );
  assert.equal(literal.functions[0].eligible, true);
  const constant = discoverCSharpInSource(
    "src/App/M.cs",
    wrap("    private const int LIMIT = 10;\n    public static int Cap(int x) { return System.Math.Min(x, LIMIT); }"),
  );
  assert.equal(constant.functions[0].eligible, true);
  // A qualified reach into another type in the same file reads
  // that type's class-level state.
  const qualified = discoverCSharpInSource(
    "src/App/M.cs",
    "class Other {\n    public static int total = 0;\n}\n" +
      "public class M {\n    public static int Read() { return Other.total; }\n}\n",
  );
  const readFn = qualified.functions.find((fn) => fn.name === "Read");
  assert.equal(readFn.eligible, false);
  assert.equal(readFn.reason, "Reads class-level state (total) that can change between calls");
});

test("discoverCSharpInSource separates receiver mutation from input mutation on methods", () => {
  const source =
    "public class Basket {\n" +
    "    private System.Collections.Generic.List<string> items;\n" +
    "    private int count;\n" +
    "    public int Size() { return items.Count; }\n" +
    "    public void Add(string item) { this.items.Add(item); }\n" +
    "    public void Reset() { count = 0; }\n" +
    "    public void ClearAll(System.Collections.Generic.List<string> xs) { xs.Clear(); }\n" +
    "}\n";
  const found = discoverCSharpInSource("src/App/Basket.cs", source);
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

test("discoverCSharpInSource counts unbound lambdas and leaves bound ones and local functions alone", () => {
  const source =
    "public class M {\n" +
    "    public static void Run(System.Collections.Generic.List<string> xs) {\n" +
    "        System.Func<int, int> f = x => x + 1;\n" +
    "        xs.ForEach(x => { });\n" +
    "        int Local(int y) { return y * 2; }\n" +
    "    }\n" +
    "}\n";
  const found = discoverCSharpInSource("src/App/M.cs", source);
  assert.equal(found.functions.length, 1);
  assert.equal(found.functions[0].eligible, true);
  assert.equal(found.anonymousCallbacks, 1);
});

test("discoverCSharpInSource surfaces screen refusals and parse errors as ineligibility", () => {
  const printed = discoverCSharpInSource(
    "src/App/M.cs",
    "public class M {\n    public static void F(int x) { System.Console.WriteLine(x); }\n}\n",
  );
  assert.equal(printed.functions[0].eligible, false);
  assert.equal(
    printed.functions[0].reason,
    "It writes output as it runs, which is a side effect BlindMerge cannot test on inputs alone.",
  );
  const broken = discoverCSharpInSource(
    "src/App/M.cs",
    "public class M {\n" +
      "    public static int Ok(int x) { return x; }\n" +
      "    public static int Broken(int x) { return x + ; }\n" +
      "}\n",
  );
  const okFn = broken.functions.find((fn) => fn.name === "Ok");
  const brokenFn = broken.functions.find((fn) => fn.name === "Broken");
  assert.equal(okFn.eligible, true);
  assert.equal(brokenFn.eligible, false);
  assert.equal(brokenFn.reason, PARSE_ERROR_REASON);
  const classified = discoverCSharpInSource(
    "test/App.Tests/MTest.cs",
    "public class MTest {\n    public static int F(int x) { return x; }\n}\n",
  );
  assert.equal(classified.classification, "test file (out of v1 scan scope)");
  assert.equal(classified.functions.length, 0);
});

// ---------------------------------------------------------------------------
// Discovery over a tree
// ---------------------------------------------------------------------------

test("discoverCSharpInTree accounts for every file and function", () => {
  const result = discoverCSharpInTree([
    {
      path: "src/App/A.cs",
      source:
        "public class A {\n" +
        "    public static int Ok(int x) { return x; }\n" +
        "    public static void Bad(int[] items) { items[0] = 1; }\n" +
        "}\n",
    },
    { path: "src/App/Empty.cs", source: "public class Empty {\n    private int count;\n}\n" },
    { path: "src/App.Tests/ATest.cs", source: "public class ATest {\n    public static int T(int x) { return x; }\n}\n" },
    { path: "third_party/lib/V.cs", source: "public class V {\n    public static int V2(int x) { return x; }\n}\n" },
    { path: "src/App/C.py", source: "def c(x):\n    return x\n" },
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
  assert.equal(result.functions[0].name, "Ok");
  assert.equal(result.ineligible[0].name, "Bad");
});

// ---------------------------------------------------------------------------
// Language stage surface
// ---------------------------------------------------------------------------

test("the C# stages are exported in adapter shape, and the adapter is registered", () => {
  assert.deepEqual(CSHARP_EXTENSIONS, [".cs"]);
  assert.equal(screenCSharp, checkCSharpPurity);
  // Registration landed as its own change (card 205) once every
  // stage existed: adapterForFile claims .cs files for C#. (This
  // test pinned the pre-registration state long after it landed;
  // card 204 records the correction, folded into the card 207
  // change that registered Java and moved the set again.)
  assert.equal(adapterForFile("src/App/Program.cs"), csharpAdapter);
  assert.equal(adapterForId("csharp"), csharpAdapter);
  assert.deepEqual(
    registeredAdapters().map((adapter) => adapter.id),
    ["javascript", "typescript", "python", "csharp", "java"],
  );
});
