"""Compare independent JS and Lean decisions. No live service or credential access."""
from hashlib import sha256
from itertools import permutations
import json
from pathlib import Path
import runpy
import subprocess

ROOT = Path(__file__).resolve().parent
EX = runpy.run_path(str(ROOT / "examples.py"))
require = EX["require"]


def probes(records):
    runtime, gates, controls = [], [], []
    expected = {"census": (7225, 21), "graph": (512, 5)}
    base, indices, allowed = [], [], []
    for ordinal, label, doc in records:
        row = EX["observation"](doc)
        base.append(EX["trial"](row))
        indices.append(ordinal)
        allowed.append("1" if label == "FULL" else "0")
        if label != "FULL":
            continue
        for changed in EX["controls"](doc):
            controls.append(EX["trial"](changed))
        for pending, seal in EX["probes"](doc):
            runtime.append({"pending": pending, "seal": seal})
            shape = tuple(v for k, v in seal.items() if k != "mismatch")
            gates.append("gateOK " + EX["encode"](EX["claims"](pending)) + " " + EX["encode"](shape))
    windows, comparisons = [], []
    for first in range(3):
        limits = [2000, 2000, 2000]
        limits[first] = 1000
        for now in (948, 949, 950, 999, 1000, 1001):
            for change in ("ok", "receiver", "stop", "channel", "policy"):
                windows.append(dict(deadlines=limits, now=now, change=change))
                statuses = [change != k for k in ("channel", "policy", "stop", "receiver")]
                comparisons.append("windowOK " + " ".join(EX["encode"](n) for n in [limits, now, *statuses]))
    expected.update(gate=(343, 7), observed=(18, 7), mutated=(140, 0), windows=(90, 6))
    data = dict(gate=gates, observed=base, mutated=controls, windows=comparisons)
    return dict(probes=runtime, windows=windows), data, indices, "".join(allowed), expected


ITERATORS = {"histories": (6, "splitSessions"), "tools": (5, "readFields"), "retries": (4, "readFields")}


def compare_iterators(model, sdk):
    require(set(sdk) == set(model) == set(ITERATORS), "iterator set")
    report = {}
    for key, (width, _) in ITERATORS.items():
        # A third enumeration uses a stable sort, separate from the two filters.
        cases = list(permutations(range(width)))
        values = [sorted(p, key=lambda x: x // 3) if key == "histories" else p for p in cases]
        expected = "".join(str(i) for row in values for i in row)
        require(sdk[key]["labels"] == model[key] == expected, "iterator mismatch for " + key)
        reference = "".join(map(str, range(width)))
        passed = "".join("1" if model[key][i:i+width] == reference else "0"
                         for i in range(0, len(expected), width))
        require(sdk[key]["validated"] == passed, "upstream check mismatch for " + key)
        report[key] = dict(cases=len(cases), labels=len(expected), distinctOrders=len(set(map(tuple, values))),
                           nativeOrder=passed.count("1"), upstreamRefused=passed.count("0"),
                           upstreamSha256=sha256(passed.encode()).hexdigest(),
                           sequenceSha256=sha256(expected.encode()).hexdigest())
    return report


def executable_input(data):
    lines = ["import Verdict", "import Projection", "open WTI"]
    for key, (width, fn) in ITERATORS.items():
        lines.append(f'#eval IO.println ("{key}=" ++ emittedLabels {width} {fn})')
    for section in ("census", "graph"):
        lines.append(f'#eval IO.println ("{section}=" ++ bits {section}Bits)')
    for section, cases in data.items():
        for i in range(0, len(cases), 24):
            values = "[" + ",".join(cases[i:i+24]) + "]"
            if section in ("observed", "mutated"):
                values = f"(({values} : List Trial).map paired)"
            lines.append(f'#eval IO.println ("{section}=" ++ bits {values})')
    return "\n".join(lines) + "\n"


def run(work, folder, pins, node, lean, env):
    records = EX["observations"](folder, pins)
    runtime, data, indices, accepted, expected = probes(records)
    generated = executable_input(data)
    (work / "Compare.lean").write_text(generated)
    output = lean("Compare.lean")
    results = {key: "" for key in expected}
    sequences = {}
    for line in output.splitlines():
        key, sep, bits = line.partition("=")
        if key in ITERATORS:
            require(sep and key not in sequences, "duplicate iterator output")
            sequences[key] = bits
            continue
        require(sep and key in results and bits and not set(bits) - {"0", "1"}, "unexpected Lean result")
        results[key] += bits
    js = subprocess.run([node, str(ROOT / "runtime.mjs")], input=json.dumps(runtime), cwd=work, env=env,
                        check=False, text=True, capture_output=True, timeout=90)
    require(js.returncode == 0, "Core decision process failed " + js.stderr[:1000])
    actual = json.loads(js.stdout)
    iterators = compare_iterators(sequences, actual.pop("projections"))
    require(set(actual) == {"census", "graph", "gate", "windows"}, "missing comparison")
    for key, string in actual.items():
        require(results[key] == string, "Lean/JS mismatch for " + key)
    for key, (total, positives) in expected.items():
        require(len(results[key]) == total and results[key].count("1") == positives,
                "unexpected positive, negative or missing case for " + key)
    require(results["windows"] == ("10000" * 2 + "0" * 20) * 3, "handoff margin")
    require(results["observed"] == accepted, "record classification")
    require(results["gate"] == ("1" + "0" * 48) * 7, "gate baseline or control")
    return {
        "schema": "WTI1-PAIRED-CHECKS/1",
        "iterators": iterators,
        "generatedInputSha256": sha256(generated.encode()).hexdigest(),
        "checks": {k: {"total": len(v), "positive": v.count("1"), "negative": v.count("0"),
                       "matchedWithCore": k in actual, "decisionSha256": sha256(v.encode()).hexdigest()}
                   for k, v in results.items()},
        "observations": [{"row": idx, "paired": bit == "1"}
                         for idx, bit in zip(indices, results["observed"], strict=True)],
    }
