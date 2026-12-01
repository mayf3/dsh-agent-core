"""Rejection tests for the small source/audit gates; never compile invalid Lean."""
import json
from pathlib import Path
import shutil
import tempfile
from audit import IMPORTS, check_sources, parse_inventory
from http_binding import public_shadow_evidence

def main():
    formal = Path(__file__).resolve().parents[1]
    checks = 0
    with tempfile.TemporaryDirectory(prefix="g11-checker-") as temporary:
        target = Path(temporary)
        shutil.copytree(formal / "Recovery", target / "Recovery")
        (target / "checks").mkdir()
        shutil.copyfile(formal / "checks/Audit.lean", target / "checks/Audit.lean")
        check_sources(target)
        path = target / "Recovery/Model.lean"
        original = path.read_text()
        tokens = ["sorry", "admit", "axiom", "unsafe", "partial", "native_decide",
            "run_elab", "run_tac", "run_cmd", "elab", "macro", "macro_rules",
            "initialize", "builtin_initialize", "implemented_by", "extern", "set_option", "syntax", "#eval"]
        for token in tokens:
            # Only lexical validator input. No Lean process reads this candidate.
            path.write_text(original + "\n" + token + "\n")
            try:
                check_sources(target)
            except ValueError:
                checks += 1
            else:
                raise AssertionError("source gate accepted " + token)
        path.write_text(original + '\n-- sorry run_elab set_option\ndef harmlessText := "axiom unsafe"\n')
        check_sources(target)
        checks += 1
    rows = [f"RECOVERY_AUDIT\tRecovery.{module}\tfixture_{module}" for module in IMPORTS]
    rows += ["RECOVERY_AXIOMS\t[]", f"RECOVERY_AUDIT_COUNT\t{len(IMPORTS)}\t0"]
    valid = "\n".join(rows)
    parse_inventory(valid)
    for extra in ["RECOVERY_AXIOMS\t[]", f"RECOVERY_AUDIT_COUNT\t{len(IMPORTS)}\t0"]:
        try:
            parse_inventory(valid + "\n" + extra)
        except ValueError:
            checks += 1
        else:
            raise AssertionError("duplicate audit row accepted")
    title = "published recovery service cannot clear a live REAP slot"
    prefix = "# Subtest: " + title + "\nnot ok 1 - " + title + "\n"
    assertion = "  code: 'ERR_ASSERTION'\n  expected: 'LIVE_GENERATION_OWNERSHIP'\n"
    diagnostic = '# {"rawCleared":true,"slotBefore":"REAP","slotAfter":"EMPTY","fence":"active"}\n'
    assert public_shadow_evidence(1, prefix + "  code: 'ENOENT'\n") is None
    assert public_shadow_evidence(1, prefix + assertion) is None
    assert public_shadow_evidence(1, prefix + assertion + diagnostic.replace('"EMPTY"', '"REAP"')) is None
    assert public_shadow_evidence(1, prefix + assertion + diagnostic) is not None
    print(json.dumps({"status": "PASS", "sourceAndAuditGateChecks": checks, "publicShadowGateChecks": 4}))

if __name__ == "__main__":
    main()
