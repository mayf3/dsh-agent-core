#!/usr/bin/env python3
"""Static and executable acceptance gate for token-budget contracts."""
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
source = (ROOT / "packages/token-budget/src/index.js").read_text(encoding="utf-8")
required = {
    "turn": "turn: 500_000",
    "context": "context: 60_000",
    "run": "run: 2_000_000",
    "steps": "runSteps: 20",
    "core": "dailyCore: 20_000_000",
    "regular": "dailyRegular: 5_000_000",
    "global": "dailyGlobal: 80_000_000",
    "cron": "dailyCron: 50_000_000",
    "reserve": "coreReserve: 30_000_000",
    "compact": "compactAt: 50_000",
    "rotate": "hardRotateAt: 60_000",
}
missing = [name for name, text in required.items() if text not in source]
if missing:
    print(f"token budget gate missing contracts: {', '.join(missing)}", file=sys.stderr)
    raise SystemExit(1)
tests = sorted(str(path.relative_to(ROOT)) for path in (ROOT / "packages/token-budget/test").glob("*.test.js"))
result = subprocess.run(
    ["node", "--test", *tests],
    cwd=ROOT,
    shell=False,
    text=True,
    capture_output=True,
)
if result.returncode:
    sys.stderr.write(result.stdout + result.stderr)
    raise SystemExit(result.returncode)
print("check_token_budget_gate.py: EXIT 0")
