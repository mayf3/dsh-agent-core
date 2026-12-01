"""Complete proof module/import inventory and compiled audit receipt parsing."""
from collections import Counter
import re
from runtime import lean_code

IMPORTS = {
    "Model": ["Std"],
    "Guard": ["Recovery.Model"],
    "Safety": ["Recovery.Guard"],
    "Lifecycle": ["Recovery.Safety"],
    "Frame": ["Recovery.Lifecycle"],
    "Export": ["Recovery.Frame", "Lean.Data.Json"],
}
ALLOWED = ["propext", "Quot.sound", "Classical.choice"]

def check_sources(formal):
    if {p.stem for p in formal.glob("Recovery/*.lean")} != set(IMPORTS):
        raise ValueError("unlisted proof-slice module")
    for source in sorted(formal.glob("Recovery/*.lean")) + sorted(formal.glob("checks/*.lean")):
        code = lean_code(source.read_text())
        forbidden = re.search(r"\b(sorry|admit|axiom|unsafe|partial|native_decide)\b", code)
        if forbidden:
            raise ValueError(f"forbidden source construct {forbidden[0]} in {source}")
        if source.parent.name == "Recovery" and re.search(
            r"\b(run_elab|run_tac|run_cmd|elab|macro|macro_rules|initialize|builtin_initialize|implemented_by|extern|set_option|syntax)\b|#eval", code):
            raise ValueError("proof module meta-programming or kernel option is forbidden: " + str(source))
        imports = [name for line in re.findall(r"^import\s+([^\n]+)$", code, re.M) for name in line.split()]
        expected = IMPORTS.get(source.stem, ["Recovery.Export", "Lean"] if source.name == "Audit.lean" else None)
        if expected is None or imports != expected:
            raise ValueError("unapproved proof import inventory: " + str(source))
    return IMPORTS

def parse_inventory(text):
    safe, generated, counts, seen = 0, 0, Counter(), set()
    inventory, declared, union = [], None, None
    for line in text.splitlines():
        start = line.find("RECOVERY_")
        if start < 0:
            continue
        row = line[start:].split("\t")
        if row[0] == "RECOVERY_AXIOMS":
            if union is not None:
                raise ValueError("duplicate axiom-union row")
            union = [value.strip() for value in row[1].strip("[]").split(",") if value.strip()]
        elif row[0] == "RECOVERY_AUDIT_COUNT":
            if declared is not None:
                raise ValueError("duplicate audit-count row")
            declared = (int(row[1]), int(row[2]))
        elif row[0] in ("RECOVERY_AUDIT", "RECOVERY_RUNTIME"):
            kind, module, name = row[:3]
            if name in seen:
                raise ValueError("duplicate compiled declaration")
            seen.add(name)
            counts[module] += 1
            if kind == "RECOVERY_AUDIT":
                safe += 1
            else:
                generated += 1
            inventory.append({"module": module, "declaration": name,
                "class": "safe" if kind == "RECOVERY_AUDIT" else "generated_runtime"})
    if union is None or any(value not in ALLOWED for value in union):
        raise ValueError("unapproved or absent transitive axiom closure")
    if declared != (safe, generated) or set(counts) != {"Recovery." + m for m in IMPORTS}:
        raise ValueError("incomplete compiled declaration audit")
    return inventory, {"safeDeclarations": safe, "generatedRuntimeDeclarations": generated,
        "moduleCounts": dict(counts), "allowedAxioms": ALLOWED, "usedAxioms": union,
        "mode": "one union transitive closure rooted at every safe compiled declaration"}
