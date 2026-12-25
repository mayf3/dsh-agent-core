#!/usr/bin/env python3
"""
dsh-agent-core Context Budget & Universal Lease-Guarded Session GC Gate (v1.0)

Runtime enforcement counterpart to `formal/ContextBudgetAndGarbageCollection.lean`:
  1. Static Boot Dual-Bound Gate (`audit-boot`):
     - bootLines <= 150 AND bootTokens <= 1200 across all startup markdown files
       (`AGENTS.md`, `SOUL.md`, `TOOLS.md`, `IDENTITY.md`, `USER.md`)
     - deadReferenceLinkCount == 0 for every `docs/<file>.md` pointer in boot files
  2. Universal Lease-Guarded Session GC (`gc-sessions`):
     - Scans ALL session kinds (`interactive`, `cron-run`, `subagent`, `workflow-step`, `orphan`)
     - Protected ONLY by active live lease (`*.lock` / `*.lease` or recent mtime within grace window)
     - Archives any non-live session with `ageHours >= 24` OR `sizeKB >= 1024`
     - Default dry-run; pass `--apply` to archive into `_archived_sessions/<timestamp>/`
  3. Runtime Broker Tool-Discovery Ceiling (`check-tools`):
     - Enforces `effectiveMountedTools = min(15, static + brokerDiscovered)`
  4. Epoch Handoff Cost Estimator (`estimate-epoch`):
     - Exact O(N^2) unbounded vs. O(N) epoch-bounded cumulative input token comparison
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Iterable, List, Optional, Tuple

MAX_BOOT_LINES = 150
MAX_BOOT_TOKENS = 1200
MAX_IDLE_HOURS = 24
MAX_SESSION_KB = 1024
MAX_MOUNTED_TOOLS = 15
MAX_TOKENS_PER_TOOL_SCHEMA = 200
DEFAULT_LEASE_GRACE_SECONDS = 300  # 5 min active write grace window

BOOT_FILES = ("AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md", "USER.md")
DOC_REF_PATTERN = re.compile(r"(?:Reference:\s*|`)((?:docs|references)/[A-Za-z0-9_./-]+\.md)`?")
SESSION_EXTENSIONS = (".jsonl", ".json", ".log")
PROTECTED_CONFIG_FILENAMES = frozenset({
    "models.json",
    "auth-profiles.json",
    "sessions.json",
    "openclaw.json",
    "exec-approvals.json",
    "employees.json",
})


def estimate_tokens(text: str) -> int:
    """Conservative token estimator matching CJK + ASCII mixed agent prompts."""
    if not text:
        return 0
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    other = len(text) - cjk
    return int(cjk * 0.75 + other * 0.28) + (1 if text else 0)


def count_lines(text: str) -> int:
    if not text:
        return 0
    return text.count("\n") + (0 if text.endswith("\n") else 1)


@dataclass
class BootAuditResult:
    workspace: str
    total_lines: int
    total_tokens: int
    dead_reference_links: List[str]
    files_checked: List[str]
    passed: bool
    violations: List[str]


def audit_static_boot(
    workspace_dir: Path,
    max_lines: int = MAX_BOOT_LINES,
    max_tokens: int = MAX_BOOT_TOKENS,
) -> BootAuditResult:
    total_lines = 0
    total_tokens = 0
    dead_links: List[str] = []
    files_checked: List[str] = []

    for fname in BOOT_FILES:
        fpath = workspace_dir / fname
        if not fpath.is_file() or fpath.is_symlink():
            continue
        text = fpath.read_text(encoding="utf-8", errors="ignore")
        files_checked.append(fname)
        total_lines += count_lines(text)
        total_tokens += estimate_tokens(text)
        for match in DOC_REF_PATTERN.finditer(text):
            rel_ref = match.group(1)
            if not (workspace_dir / rel_ref).is_file():
                if rel_ref not in dead_links:
                    dead_links.append(rel_ref)

    violations: List[str] = []
    if total_lines > max_lines:
        violations.append(f"boot_lines_exceeded:{total_lines}>{max_lines}")
    if total_tokens > max_tokens:
        violations.append(f"boot_tokens_exceeded:{total_tokens}>{max_tokens}")
    if dead_links:
        violations.append(f"dead_reference_links:{','.join(dead_links)}")

    return BootAuditResult(
        workspace=str(workspace_dir),
        total_lines=total_lines,
        total_tokens=total_tokens,
        dead_reference_links=dead_links,
        files_checked=files_checked,
        passed=len(violations) == 0,
        violations=violations,
    )


def classify_session_kind(path: Path) -> str:
    lower = str(path).lower()
    if "cron" in lower:
        return "cronRun"
    if "subagent" in lower or "sub-agent" in lower:
        return "subAgent"
    if "workflow" in lower:
        return "workflowStep"
    if "orphan" in lower:
        return "orphan"
    return "interactive"


def has_live_lease(
    session_path: Path,
    now_ts: float,
    lease_grace_seconds: int = DEFAULT_LEASE_GRACE_SECONDS,
) -> bool:
    """True iff an explicit `.lock`/`.lease` sidecar exists or file was modified within grace window."""
    for suffix in (".lock", ".lease"):
        if Path(str(session_path) + suffix).exists():
            return True
    try:
        mtime = session_path.stat().st_mtime
    except OSError:
        return True  # Fail-safe: never evict if stat fails
    return (now_ts - mtime) < lease_grace_seconds


@dataclass
class SessionGcEntry:
    path: str
    kind: str
    has_live_lease: bool
    age_hours: float
    size_kb: int
    action: str  # "keep_live_lease" | "keep_healthy" | "archive"
    archived_to: Optional[str] = None


def should_archive_session(
    live_lease: bool,
    age_hours: float,
    size_kb: int,
    max_idle_hours: int = MAX_IDLE_HOURS,
    max_session_kb: int = MAX_SESSION_KB,
) -> bool:
    """Exact runtime implementation of `ContextBudgetAndGarbageCollection.shouldArchiveSession`."""
    if live_lease:
        return False
    return age_hours >= max_idle_hours or size_kb >= max_session_kb


def gc_sessions(
    sessions_root: Path,
    apply: bool = False,
    max_idle_hours: int = MAX_IDLE_HOURS,
    max_session_kb: int = MAX_SESSION_KB,
    lease_grace_seconds: int = DEFAULT_LEASE_GRACE_SECONDS,
    now_ts: Optional[float] = None,
) -> dict:
    now = time.time() if now_ts is None else now_ts
    archive_stamp = dt.datetime.fromtimestamp(now, tz=dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    archive_root = sessions_root / "_archived_sessions" / archive_stamp

    entries: List[SessionGcEntry] = []
    archived_count = 0
    archived_kb = 0
    surviving_nonlive_bloated = 0
    surviving_total_kb = 0

    for dirpath, dirnames, filenames in os.walk(sessions_root, followlinks=False):
        dirnames[:] = [d for d in dirnames if d != "_archived_sessions" and not d.startswith(".")]
        for fname in sorted(filenames):
            if fname.endswith(".lock") or fname.endswith(".lease") or fname in PROTECTED_CONFIG_FILENAMES:
                continue
            if not any(fname.endswith(ext) for ext in SESSION_EXTENSIONS):
                continue
            fpath = Path(dirpath) / fname
            if fpath.is_symlink():
                continue
            st = fpath.stat()
            size_kb = (st.st_size + 1023) // 1024
            age_hours = max(0.0, (now - st.st_mtime) / 3600.0)
            live = has_live_lease(fpath, now, lease_grace_seconds=lease_grace_seconds)
            kind = classify_session_kind(fpath)

            if should_archive_session(live, age_hours, size_kb, max_idle_hours, max_session_kb):
                archived_to: Optional[str] = None
                if apply:
                    rel = fpath.relative_to(sessions_root)
                    dest = archive_root / rel
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    shutil.move(str(fpath), str(dest))
                    archived_to = str(dest)
                archived_count += 1
                archived_kb += size_kb
                entries.append(
                    SessionGcEntry(
                        path=str(fpath),
                        kind=kind,
                        has_live_lease=False,
                        age_hours=round(age_hours, 2),
                        size_kb=size_kb,
                        action="archive",
                        archived_to=archived_to,
                    )
                )
            else:
                surviving_total_kb += size_kb
                if (not live) and (age_hours >= max_idle_hours or size_kb >= max_session_kb):
                    surviving_nonlive_bloated += 1
                entries.append(
                    SessionGcEntry(
                        path=str(fpath),
                        kind=kind,
                        has_live_lease=live,
                        age_hours=round(age_hours, 2),
                        size_kb=size_kb,
                        action="keep_live_lease" if live else "keep_healthy",
                    )
                )

    return {
        "sessions_root": str(sessions_root),
        "apply": apply,
        "scanned_count": len(entries),
        "archived_count": archived_count,
        "archived_kb": archived_kb,
        "surviving_count": len(entries) - archived_count,
        "surviving_total_kb": surviving_total_kb,
        "surviving_nonlive_bloated_count": surviving_nonlive_bloated,
        "entries": [asdict(e) for e in entries],
    }


def clamp_runtime_tools(static_tools: Iterable[str], broker_tools: Iterable[str], cap: int = MAX_MOUNTED_TOOLS) -> dict:
    ordered: List[str] = []
    seen = set()
    for t in list(static_tools) + list(broker_tools):
        if t not in seen:
            seen.add(t)
            ordered.append(t)
    mounted = ordered[:cap]
    evicted = ordered[cap:]
    return {
        "cap": cap,
        "requested_unique_count": len(ordered),
        "effective_mounted_count": len(mounted),
        "mounted_tools": mounted,
        "evicted_tools": evicted,
        "max_schema_tokens_bound": len(mounted) * MAX_TOKENS_PER_TOOL_SCHEMA,
    }


def cumulative_input_tokens(b0: int, delta: int, n: int) -> int:
    return n * b0 + (n * (n - 1) // 2) * delta


def epoch_bounded_tokens(b0: int, summary_tok: int, delta: int, m: int, k: int) -> int:
    if k <= 0:
        return 0
    first = cumulative_input_tokens(b0, delta, m)
    if k == 1:
        return first
    return first + (k - 1) * cumulative_input_tokens(b0 + summary_tok, delta, m)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="dsh-agent-core Context Budget & Universal Lease-Guarded GC Gate")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_boot = sub.add_parser("audit-boot", help="Audit static startup markdown bundle against dual bounds and dead links")
    p_boot.add_argument("workspaces", nargs="+", type=Path)
    p_boot.add_argument("--max-lines", type=int, default=MAX_BOOT_LINES)
    p_boot.add_argument("--max-tokens", type=int, default=MAX_BOOT_TOKENS)

    p_gc = sub.add_parser("gc-sessions", help="Run universal lease-guarded session GC across all session kinds")
    p_gc.add_argument("sessions_root", type=Path)
    p_gc.add_argument("--apply", action="store_true", help="Actually move eligible sessions to _archived_sessions/")
    p_gc.add_argument("--max-idle-hours", type=int, default=MAX_IDLE_HOURS)
    p_gc.add_argument("--max-session-kb", type=int, default=MAX_SESSION_KB)
    p_gc.add_argument("--lease-grace-seconds", type=int, default=DEFAULT_LEASE_GRACE_SECONDS)

    p_est = sub.add_parser("estimate-epoch", help="Compare unbounded O(N^2) vs epoch-bounded O(N) token cost")
    p_est.add_argument("--boot-tokens", type=int, default=600)
    p_est.add_argument("--summary-tokens", type=int, default=800)
    p_est.add_argument("--delta-tokens", type=int, default=1200)
    p_est.add_argument("--turns-per-epoch", type=int, default=20)
    p_est.add_argument("--epochs", type=int, default=5)

    args = parser.parse_args(argv)

    if args.cmd == "audit-boot":
        results = [asdict(audit_static_boot(w, args.max_lines, args.max_tokens)) for w in args.workspaces]
        all_passed = all(r["passed"] for r in results)
        print(json.dumps({"passed": all_passed, "results": results}, ensure_ascii=False, indent=2))
        return 0 if all_passed else 1

    if args.cmd == "gc-sessions":
        report = gc_sessions(
            args.sessions_root,
            apply=args.apply,
            max_idle_hours=args.max_idle_hours,
            max_session_kb=args.max_session_kb,
            lease_grace_seconds=args.lease_grace_seconds,
        )
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    if args.cmd == "estimate-epoch":
        n = args.turns_per_epoch * args.epochs
        unbounded = cumulative_input_tokens(args.boot_tokens, args.delta_tokens, n)
        bounded = epoch_bounded_tokens(
            args.boot_tokens, args.summary_tokens, args.delta_tokens, args.turns_per_epoch, args.epochs
        )
        saved = unbounded - bounded
        pct = round(100.0 * saved / unbounded, 2) if unbounded > 0 else 0.0
        print(
            json.dumps(
                {
                    "total_turns": n,
                    "unbounded_tokens": unbounded,
                    "epoch_bounded_tokens": bounded,
                    "tokens_saved": saved,
                    "reduction_percent": pct,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
