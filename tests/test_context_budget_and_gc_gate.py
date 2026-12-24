import importlib.util
import os
import tempfile
import time
import unittest
from pathlib import Path

import sys
SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "context-budget-and-gc-gate.py"
SPEC = importlib.util.spec_from_file_location("context_budget_and_gc_gate", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
gate = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = gate
SPEC.loader.exec_module(gate)


class TestContextBudgetAndGcGate(unittest.TestCase):
    def test_line_count_gaming_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            # Only 10 lines (well below 150) but > 1200 tokens
            long_line = ("word " * 1200).strip()
            (ws / "AGENTS.md").write_text("\n".join([long_line] * 10), encoding="utf-8")
            res = gate.audit_static_boot(ws)
            self.assertFalse(res.passed)
            self.assertTrue(any(v.startswith("boot_tokens_exceeded:") for v in res.violations))

    def test_dead_reference_link_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            (ws / "AGENTS.md").write_text(
                "# AGENTS\nReference: docs/social.md\n",
                encoding="utf-8",
            )
            res = gate.audit_static_boot(ws)
            self.assertFalse(res.passed)
            self.assertIn("docs/social.md", res.dead_reference_links)

    def test_compliant_slim_boot_bundle_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            (ws / "docs").mkdir()
            (ws / "docs" / "startup-reference.md").write_text("# Ref\nDetails.\n", encoding="utf-8")
            (ws / "AGENTS.md").write_text(
                "# AGENTS\n- Read `SOUL.md`\n- Reference: docs/startup-reference.md\n",
                encoding="utf-8",
            )
            (ws / "SOUL.md").write_text("# SOUL\nBe crisp and honest.\n", encoding="utf-8")
            res = gate.audit_static_boot(ws)
            self.assertTrue(res.passed, msg=res.violations)
            self.assertEqual(res.dead_reference_links, [])

    def test_universal_gc_archives_stale_cron_run_and_protects_live_lease(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            now = 1_800_000_000.0
            old_ts = now - 658 * 3600  # 27 days ago (reproducing hr-agent cron-run leak)

            # 1. Stale 27-day cron-run session (non-live, 2MB) -> MUST archive
            cron_file = root / "agt_hr-agent" / "cron-run-001.jsonl"
            cron_file.parent.mkdir(parents=True)
            cron_file.write_bytes(b"x" * (2 * 1024 * 1024))
            os.utime(cron_file, (old_ts, old_ts))

            # 2. Oversized orphan session (non-live, 1.5MB, 1h old) -> MUST archive
            orphan_file = root / "orphan-session-99.jsonl"
            orphan_file.write_bytes(b"y" * (1536 * 1024))
            os.utime(orphan_file, (now - 3600, now - 3600))

            # 3. Actively leased session (>2MB, old mtime, BUT holds .lock) -> MUST NOT archive
            live_file = root / "agt_cto-agent" / "active-build.jsonl"
            live_file.parent.mkdir(parents=True)
            live_file.write_bytes(b"z" * (2 * 1024 * 1024))
            os.utime(live_file, (old_ts, old_ts))
            Path(str(live_file) + ".lock").write_text("pid=12345", encoding="utf-8")

            # 4. Healthy small recent session (20KB, 2h old) -> keep
            healthy_file = root / "agt_qa-reviewer" / "recent.jsonl"
            healthy_file.parent.mkdir(parents=True)
            healthy_file.write_bytes(b"a" * (20 * 1024))
            os.utime(healthy_file, (now - 7200, now - 7200))

            report = gate.gc_sessions(root, apply=True, now_ts=now)
            self.assertEqual(report["archived_count"], 2)
            self.assertEqual(report["surviving_nonlive_bloated_count"], 0)
            self.assertFalse(cron_file.exists())
            self.assertFalse(orphan_file.exists())
            self.assertTrue(live_file.exists())
            self.assertTrue(healthy_file.exists())

    def test_runtime_broker_tool_cap_enforced_at_15(self):
        static_tools = [f"static_{i}" for i in range(10)]
        broker_tools = [f"broker_{i}" for i in range(12)]
        res = gate.clamp_runtime_tools(static_tools, broker_tools)
        self.assertEqual(res["effective_mounted_count"], 15)
        self.assertEqual(len(res["evicted_tools"]), 7)
        self.assertLessEqual(res["max_schema_tokens_bound"], 15 * gate.MAX_TOKENS_PER_TOOL_SCHEMA)

    def test_epoch_handoff_strictly_cheaper_than_unbounded(self):
        unbounded = gate.cumulative_input_tokens(b0=600, delta=1200, n=100)
        bounded = gate.epoch_bounded_tokens(b0=600, summary_tok=800, delta=1200, m=20, k=5)
        self.assertLess(bounded, unbounded)


if __name__ == "__main__":
    unittest.main()
