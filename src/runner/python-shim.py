# The Python runner shim: the execution half of Python support,
# in the shape the universal language support investigation set
# (~/workspace/blindmerge/universal-language-support.md, route 2).
#
# The engine stays in TypeScript. This program is the one small
# runner Python needs: it speaks JSON lines on stdin and stdout.
# One request line carries one function's source, its name, its
# per-case time limit and the batch of cases for it; one response
# line carries one row per case, in the order the cases arrived:
#
#   request  {"source": str, "name": str, "timeoutMs": int,
#             "cases": [{"args": <encoded list>}, ...]}
#   response {"rows": [<row>, ...]}
#
# A row is one of:
#   {"status": "returned", "result": <encoded value>}
#   {"status": "threw", "errorName": str, "errorMessage": str}
#   {"status": "timed-out"}
#   {"status": "limit-exceeded"}
#   {"status": "could-not-run", "reason": str}
#
# Could-not-run is the protocol's fourth outcome, for failures at
# the execution boundary itself: an argument value the wire cannot
# carry into Python, or a call Python refuses to bind (a TypeError
# raised before the function's own code runs). It is reported as
# its own row kind so the caller never counts it as held or as
# broke; the TypeScript side keeps it out of the held count.
#
# Values cross the wire as JSON with the tagged wrappers
# src/runner/serialize.js already defines (the tag key is the
# same), extended with the Python-side types the battery value
# mapping in src/runner/python-values.ts documents: tuple, set,
# bytes, date and datetime, decimal and fraction. Arguments are
# decoded fresh from the wire for every case, so no case can
# contaminate a later case through an argument it mutated. State
# the function itself keeps, a mutable default argument above
# all, behaves exactly as Python defines it and persists across
# the cases of one function in the order they arrive: the
# recorded-order caution the Python benchmark corpus carries.
#
# Isolation is honest about its limits, as the investigation
# requires. Python has no in-process sandbox worth trusting, so
# the defence here is layered: the TypeScript side runs the
# deterministic purity screen (src/runner/purity-python.ts)
# before anything reaches this program and turns away functions
# that reach for the filesystem, the network, the clock and
# similar capabilities; this program runs one function per
# process, with the usual dangerous builtins absent from the
# namespace it defines functions in, an address-space limit set
# at start-up, a per-case timer, and a parent that holds a hard
# kill deadline over the whole batch. Scans execute on GitHub
# Actions runners, which is the process isolation boundary this
# design leans on.
#
# Pure standard-library helpers are pre-bound in the namespace,
# the per-language judgement call the investigation describes:
# the math, copy, re, collections, itertools, functools,
# statistics, decimal and fractions modules, the datetime
# module's common names, and Decimal and Fraction themselves.
# Third-party packages are out: a function needing one fails to
# find the name and its rows land as threw, with the screen and
# discovery responsible for turning such functions away earlier
# where they can see the import.

import base64
import builtins
import json
import math
import resource
import signal
import sys
import traceback

TAG = "__blindMergeType"
SOURCE_FILENAME = "<blindmerge-python>"

# The builtins a pure function may use: data constructors and
# pure helpers, the common exception types (so raise and except
# work as written), and nothing that reaches the outside world.
# Absent, deliberately: open, input, eval, exec, compile,
# __import__, globals, locals, vars, breakpoint, help, exit,
# quit, print (output writing is the screen's to refuse first;
# it stays absent here as well), and the object-introspection
# set (getattr, setattr, delattr, hasattr stay: attribute access
# on data is ordinary pure code, and the screen, not this list,
# is the purity judge).
_ALLOWED_BUILTINS = [
    "abs", "all", "any", "ascii", "bin", "bool", "bytearray",
    "bytes", "callable", "chr", "complex", "dict", "divmod",
    "enumerate", "filter", "float", "format", "frozenset",
    "getattr", "hasattr", "hash", "hex", "id", "int",
    "isinstance", "issubclass", "iter", "len", "list", "map",
    "max", "min", "next", "oct", "ord", "pow", "range", "repr",
    "reversed", "round", "set", "slice", "sorted", "str", "sum",
    "tuple", "type", "zip",
    "ArithmeticError", "AssertionError", "AttributeError",
    "BaseException", "Exception", "IndexError", "KeyError",
    "LookupError", "NameError", "NotImplementedError",
    "OverflowError", "RuntimeError", "StopIteration", "TypeError",
    "ValueError", "ZeroDivisionError", "True", "False", "None",
]


class _CaseTimeout(Exception):
    """Raised by the per-case timer when a call overruns."""


class _CouldNotRun(Exception):
    """Raised when a wire value cannot become a Python value."""


def _raise_timeout(signum, frame):
    raise _CaseTimeout()


def _prebound_namespace():
    import collections
    import copy
    import datetime
    import decimal
    import fractions
    import functools
    import itertools
    import re
    import statistics

    safe_builtins = {}
    for name in _ALLOWED_BUILTINS:
        if hasattr(builtins, name):
            safe_builtins[name] = getattr(builtins, name)
    namespace = {
        "__builtins__": safe_builtins,
        "math": math,
        "copy": copy,
        "re": re,
        "collections": collections,
        "itertools": itertools,
        "functools": functools,
        "statistics": statistics,
        "datetime": datetime,
        "date": datetime.date,
        "time": datetime.time,
        "timedelta": datetime.timedelta,
        "Decimal": decimal.Decimal,
        "Fraction": fractions.Fraction,
    }
    return namespace


def decode_value(value):
    """Rebuild a Python value from its wire form."""
    if isinstance(value, list):
        return [decode_value(item) for item in value]
    if isinstance(value, dict):
        tag = value.get(TAG)
        if isinstance(tag, str):
            if tag == "undefined":
                # Python has one null: JavaScript's undefined and
                # null both land as None.
                return None
            if tag == "NaN":
                return float("nan")
            if tag == "Infinity":
                return float("inf")
            if tag == "-Infinity":
                return float("-inf")
            if tag == "bigint":
                return int(value["value"])
            if tag == "date":
                import datetime

                text = value["value"]
                if "T" in text:
                    return datetime.datetime.fromisoformat(
                        text.replace("Z", "+00:00")
                    )
                return datetime.date.fromisoformat(text)
            if tag in ("symbol", "symbol-for", "function"):
                raise _CouldNotRun(
                    "a %s value has no Python equivalent" % tag
                )
            # An unknown tag is data, not a wrapper: fall through
            # and rebuild the dict as written.
        return {key: decode_value(item) for key, item in value.items()}
    return value


def encode_value(value, seen=None):
    """Turn a Python return value into its wire form."""
    import datetime
    import decimal
    import fractions

    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if math.isnan(value):
            return {TAG: "NaN"}
        if math.isinf(value):
            return {TAG: "Infinity" if value > 0 else "-Infinity"}
        return value
    if isinstance(value, datetime.datetime):
        return {TAG: "date", "value": value.isoformat()}
    if isinstance(value, datetime.date):
        return {TAG: "date", "value": value.isoformat()}
    if isinstance(value, decimal.Decimal):
        return {TAG: "decimal", "value": str(value)}
    if isinstance(value, fractions.Fraction):
        return {
            TAG: "fraction",
            "value": "%d/%d" % (value.numerator, value.denominator),
        }
    if isinstance(value, (bytes, bytearray)):
        return {
            TAG: "bytes",
            "value": base64.b64encode(bytes(value)).decode("ascii"),
        }
    if seen is None:
        seen = set()
    if id(value) in seen:
        return {TAG: "python-object", "type": type(value).__name__,
                "repr": "<circular>"}
    if isinstance(value, (list, tuple)):
        seen.add(id(value))
        try:
            items = [encode_value(item, seen) for item in value]
        finally:
            seen.discard(id(value))
        if isinstance(value, tuple):
            return {TAG: "tuple", "items": items}
        return items
    if isinstance(value, (set, frozenset)):
        items = [encode_value(item, seen) for item in value]
        # Sets have no order; sort by wire text so the same set
        # always crosses as the same row.
        items.sort(key=lambda item: json.dumps(item, sort_keys=True))
        return {TAG: "set", "items": items}
    if isinstance(value, dict):
        seen.add(id(value))
        try:
            if all(isinstance(key, str) for key in value):
                return {
                    key: encode_value(item, seen)
                    for key, item in value.items()
                }
            return {
                TAG: "dict",
                "entries": [
                    [encode_value(key, seen), encode_value(item, seen)]
                    for key, item in value.items()
                ],
            }
        finally:
            seen.discard(id(value))
    try:
        text = repr(value)
    except Exception:
        text = "<unrepresentable>"
    if len(text) > 160:
        text = text[:157] + "..."
    return {TAG: "python-object", "type": type(value).__name__,
            "repr": text}


def _error_text(exc):
    message = str(exc)
    return message if message else type(exc).__name__


def _ran_own_code(exc, fn):
    """Whether the traceback reaches the function's own code.

    A TypeError raised with no frame inside the exec'd source is
    Python refusing to bind the call (wrong argument count, an
    unexpected keyword), which is an execution-boundary failure,
    not the function breaking: could-not-run, not threw.
    """
    frames = traceback.extract_tb(exc.__traceback__)
    return any(frame.filename == SOURCE_FILENAME for frame in frames)


def run_case(fn, raw_args, timeout_ms):
    try:
        args = decode_value(raw_args)
    except _CouldNotRun as exc:
        return {"status": "could-not-run", "reason": str(exc)}
    except Exception as exc:  # malformed wire data for this case
        return {
            "status": "could-not-run",
            "reason": "an argument could not be read: %s" % _error_text(exc),
        }
    use_timer = timeout_ms and timeout_ms > 0 and hasattr(signal, "setitimer")
    if use_timer:
        signal.signal(signal.SIGALRM, _raise_timeout)
        signal.setitimer(signal.ITIMER_REAL, timeout_ms / 1000.0)
    try:
        result = fn(*args)
    except _CaseTimeout:
        return {"status": "timed-out"}
    except MemoryError:
        return {"status": "limit-exceeded"}
    except TypeError as exc:
        if not _ran_own_code(exc, fn):
            return {
                "status": "could-not-run",
                "reason": "the call could not be bound: %s" % _error_text(exc),
            }
        return {
            "status": "threw",
            "errorName": type(exc).__name__,
            "errorMessage": _error_text(exc),
        }
    except BaseException as exc:  # the function under test raised
        return {
            "status": "threw",
            "errorName": type(exc).__name__,
            "errorMessage": _error_text(exc),
        }
    finally:
        if use_timer:
            signal.setitimer(signal.ITIMER_REAL, 0)
    try:
        return {"status": "returned", "result": encode_value(result)}
    except Exception as exc:
        return {
            "status": "could-not-run",
            "reason": "the returned value could not be carried back: %s"
            % _error_text(exc),
        }


def run_request(request):
    cases = request.get("cases") or []
    timeout_ms = request.get("timeoutMs") or 0
    namespace = _prebound_namespace()
    try:
        code = compile(request.get("source") or "", SOURCE_FILENAME, "exec")
        exec(code, namespace)
    except BaseException as exc:
        reason = "the source could not be loaded: %s: %s" % (
            type(exc).__name__,
            _error_text(exc),
        )
        return {
            "rows": [
                {"status": "could-not-run", "reason": reason} for _ in cases
            ]
        }
    fn = namespace.get(request.get("name") or "")
    if not callable(fn):
        reason = "the source does not define a callable under that name"
        return {
            "rows": [
                {"status": "could-not-run", "reason": reason} for _ in cases
            ]
        }
    return {"rows": [run_case(fn, case.get("args") or [], timeout_ms)
                     for case in cases]}


def main(argv):
    # argv[1], when present, is the address-space limit in
    # megabytes for this process: the caller's memory limit plus
    # the interpreter's own baseline, set by the TypeScript side.
    # A case that trips it dies as MemoryError where Python can
    # raise it, and the parent reads a dead process as the limit
    # where the rows stop.
    if len(argv) > 1:
        try:
            limit_mb = int(argv[1])
            if limit_mb > 0:
                limit = limit_mb * 1024 * 1024
                resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        except (ValueError, OSError):
            pass
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
            response = run_request(request)
        except Exception as exc:  # a malformed request line
            response = {
                "rows": [],
                "error": "the request could not be read: %s" % _error_text(exc),
            }
        sys.stdout.write(json.dumps(response) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
