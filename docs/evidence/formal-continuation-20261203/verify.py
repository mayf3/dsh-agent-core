"""Re-run the four local proof/evidence checks and verify the combined receipt."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
B = "372d5896d130812ec265e7097b62c63f55d4c536"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--primitives", type=Path, help="Local Git repository with the pinned upstream commit")
    parser.add_argument("--record", action="store_true", help="Refresh the combined receipt after verification")
    args = parser.parse_args()
    upstream = ["--primitives", str(args.primitives.resolve())] if args.primitives else []
    checks = [
        ("deadline/verification.json", ["deadline/run.py", "--check"]),
        ("observation.json", ["check_observation.py"]),
        ("core1/receipt.json", ["core1/run.py", *upstream]),
        ("responsibility/verification.json", ["responsibility/run.py", "--check"]),
    ]
    verified, digests = {}, {}
    for name, command in checks:
        print(f"Verifying {command[0]}", flush=True)
        completed = subprocess.run([sys.executable, "-B", *command], cwd=HERE, capture_output=True, text=True)
        if completed.returncode:
            sys.stderr.write(completed.stdout + completed.stderr)
            raise SystemExit(completed.returncode)
        raw = (HERE / name).read_bytes()
        digests[name] = sha256(raw).hexdigest()
        verified[name] = json.loads(raw)
    deadline, observer, core, responsibility = [verified[name] for name, _ in checks]
    if {deadline["revision"], observer["implementation_revision"], core["consumer"], responsibility["coordinate"]} != {B}:
        raise ValueError("The four results refer to different DSH inputs")
    counts = {"NotificationDeadline": len(deadline["axiom_audit"]),
              "RecoveryObservation": len(observer["axioms_by_theorem"]),
              "Responsibility": responsibility["kernel_theorems"]}
    summary = {
        "implementation_revision": B,
        "receipt_sha256": digests,
        "new_named_model_theorems_by_namespace": counts,
        "new_named_model_theorems": sum(counts.values()),
        "reused_consumer_theorem": core["theorem"],
        "primitives": core["primitives"],
        "consumer_graph_theorems_at_B": core["baseline_counts_covered_total"]["theorems"],
        "research_graph_theorems": core["experiments"]["bound"]["theorems"],
        "research_graph_product_acceptance": core["experiments"]["bound"]["acceptance"],
        "rejected_core1_binding_controls": sum(not c["requested_property_bound"] for c in core["experiments"].values()),
        "host_timer_points": len(deadline["native_delay_ms"]),
        "handler_comparisons": len(deadline["controlled_races"]),
        "rejected_deadline_mutants": len(deadline["rejected_mutants"]),
        "observation_comparisons": len(observer["matched_vectors"]),
        "responsibility_crash_comparisons": len(responsibility["lean_witness_vectors"]),
        "product_refinement": "OPEN",
    }
    output = HERE / "verification.json"
    content = json.dumps(summary, indent=2, sort_keys=True) + "\n"
    if args.record:
        output.write_text(content)
    elif output.read_text() != content:
        raise ValueError("Fresh combined receipt differs from verification.json")
    print(content, end="")


if __name__ == "__main__":
    main()
