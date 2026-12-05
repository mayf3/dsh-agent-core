"""Fail-closed binding for the narrow PR715 source slice; no third-party parser.

A small lexer masks comments and treats quoted/template literals as indivisible
atoms. Exact source pins detect all drift. Independent executable-token checks
identify the ordering/load/capacity/append wiring, and are mutation-tested with
pins disabled. This is source qualification, not JavaScript formal refinement.
"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

SOURCES = {
    "helper": "packages/scheduler/src/admission-order.js",
    "scheduler": "packages/scheduler/src/scheduler.js",
    "reservation": "packages/scheduler/src/occurrence-reservation.js",
    "engine": "packages/scheduler/src/occurrence.js",
}


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def tokens(source: str) -> list[tuple[str, int, int]]:
    result = []
    i = 0
    while i < len(source):
        if source[i].isspace():
            i += 1
            continue
        if source.startswith("//", i):
            end = source.find("\n", i + 2)
            i = len(source) if end < 0 else end + 1
            continue
        if source.startswith("/*", i):
            end = source.find("*/", i + 2)
            if end < 0:
                raise ValueError("Unterminated JavaScript comment")
            i = end + 2
            continue
        start = i
        if source[i] in "'\"`":
            quote = source[i]
            i += 1
            while i < len(source):
                if source[i] == "\\":
                    i += 2
                elif source[i] == quote:
                    i += 1
                    break
                else:
                    i += 1
            else:
                raise ValueError("Unterminated JavaScript literal")
        else:
            word = re.match(r"[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+|===|!==|=>|\?\?|\?\.|>=|<=|==|!=|\+\+|--|&&|\|\||\+=|-=", source[i:])
            i += len(word[0]) if word else 1
        result.append((source[start:i], start, i))
    return result


def values(source: str) -> list[str]:
    return [token[0] for token in tokens(source)]


def at(haystack: list[str], fragment: str) -> int:
    needle = values(fragment)
    positions = [i for i in range(len(haystack) - len(needle) + 1)
                 if haystack[i:i + len(needle)] == needle]
    if len(positions) != 1:
        raise AssertionError(f"Expected one executable anchor, found {len(positions)}: {fragment}")
    return positions[0]


def block(source: str, header: str) -> tuple[str, list[str]]:
    ts = tokens(source)
    vs = [t[0] for t in ts]
    start = at(vs, header)
    opening = start + len(values(header)) - 1
    if vs[opening] != "{":
        raise AssertionError("Block header must include opening brace")
    depth = 0
    for i in range(opening, len(ts)):
        depth += (vs[i] == "{") - (vs[i] == "}")
        if depth == 0:
            return source[ts[start][1]:ts[i][2]], vs[start:i + 1]
    raise AssertionError(f"Unclosed source block: {header}")


def structural(sources: dict[str, str]) -> dict[str, str]:
    helper, hv = block(sources["helper"], "export function orderJobsByLastAdmission(jobs, occurrences) {")
    entries = at(hv, "for (const [index, occurrence] of occurrences.entries()) {")
    overwrite = at(hv, "lastAdmission.set(occurrence.jobId, index)")
    key = at(hv, "last: lastAdmission.get(job.id) ?? -1")
    comparator = at(hv, ".sort((a, b) => a.last - b.last || a.order - b.order)")
    if not entries < overwrite < key < comparator:
        raise AssertionError("Helper scan/last-key/comparator order changed")
    scheduler = values(sources["scheduler"])
    at(scheduler, "import { orderJobsByLastAdmission } from './admission-order.js'")
    at(scheduler, "Object.assign(Scheduler.prototype, occurrenceEngineMethods)")
    tick, tv = block(sources["scheduler"], "async _tickOnce() {")
    startup, sv = block(sources["scheduler"], "async _startupCatchup() {")
    ordering = "for (const job of orderJobsByLastAdmission(this.doc.jobs, this.doc.occurrences)) {"
    tick_order = at(tv, ordering)
    tick_load = at(tv, "await this.load()")
    lease = at(tv, "const leaseHeld = await this._assertEngineLeaseHeld()")
    queue = at(tv, "const candidates = []")
    iterate = at(tv, "for (const candidate of candidates) {")
    reserve = at(tv, "reserved = await this._reserve(candidate,")
    capacity = at(tv, "if (this._inflight.size >= this.concurrency) break")
    dedup = at(tv, "if (reserved.deduped) continue")
    dispatch = at(tv, "void this._runOccurrence(reserved.job, reserved.record)")
    if not lease < tick_load < queue < tick_order < iterate < capacity < reserve < dedup < dispatch:
        raise AssertionError("Tick freshness/selection/capacity/reserve/dispatch order changed")
    # The collected candidates are a subsequence of the ordered definitions.
    for operation in ["sort", "reverse", "unshift", "splice"]:
        if any(tv[i:i + 3] == ["candidates", ".", operation] for i in range(len(tv) - 2)):
            raise AssertionError("Candidate order mutated after the pre-scan")
    at(tv, "candidates.push({ kind: 'retry', job,")
    at(tv, "candidates.push({ kind: 'natural', job,")
    start_lease = at(sv, "if (!(await this._assertEngineLeaseHeld())) return 0")
    start_order = at(sv, ordering)
    start_capacity = at(sv, "if (this._inflight.size >= this.concurrency) break")
    start_reserve = at(sv, "const reserved = await this._reserve({")
    start_dedup = at(sv, "if (!reserved || reserved.deduped) continue")
    start_dispatch = at(sv, "void this._runOccurrence(reserved.job, reserved.record)")
    if not start_lease < start_order < start_capacity < start_reserve < start_dedup < start_dispatch:
        raise AssertionError("Startup selection/reserve order changed")
    reservation, rv = block(sources["reservation"], "export async function reserveOccurrence(candidate, onRejection = () => {}) {")
    transaction = at(rv, "await this.store.mutateDoc((latest) => {")
    replay = at(rv, "return { value: { record: byCoords, deduped: true } }")
    enabled = at(rv, "if (!job || !job.enabled) return refuse('job_missing_or_disabled')")
    runnable = at(rv, "this.invoker.assertRunnable(job.agentId)")
    append = at(rv, "latest.occurrences.push(record)")
    success = at(rv, "return { value: { record, deduped: false } }")
    publish = at(rv, "this.doc = doc")
    if not transaction < replay < enabled < runnable < append < success < publish:
        raise AssertionError("Reservation append/idempotence/publication order changed")
    for operation in ["unshift", "sort", "reverse", "splice"]:
        if any(rv[i:i + 5] == ["latest", ".", "occurrences", ".", operation] for i in range(len(rv) - 4)):
            raise AssertionError("Authoritative occurrence order changed")
    engine = values(sources["engine"])
    at(engine, "import { reserveOccurrence } from './occurrence-reservation.js'")
    at(engine, "_reserve: reserveOccurrence")
    return {"helper": helper, "tick": tick, "startup": startup, "reservation": reservation}


def check(root: Path, manifest: dict) -> tuple[dict[str, str], dict[str, str]]:
    sources = {}
    for name, relative in SOURCES.items():
        raw = (root / relative).read_bytes()
        if sha256(raw) != manifest["source_sha256"][relative]:
            raise AssertionError(f"Pinned source drift: {relative}; requalify this bounded slice")
        sources[name] = raw.decode()
    return sources, structural(sources)


def replace_once(source: str, old: str, new: str) -> str:
    if source.count(old) != 1:
        raise AssertionError(f"Mutation anchor must be unique: {old}")
    return source.replace(old, new)


def mutation_checks(sources: dict[str, str]) -> list[dict]:
    ordered = "for (const job of orderJobsByLastAdmission(this.doc.jobs, this.doc.occurrences)) {"
    mutations = []
    for ordinal, label in [(0, "tick-bypasses-helper"), (1, "startup-bypasses-helper")]:
        copy = dict(sources)
        parts = copy["scheduler"].split(ordered)
        if len(parts) != 3:
            raise AssertionError("Expected exactly two admission ordering sites")
        replacements = [ordered, ordered]
        replacements[ordinal] = "for (const job of this.doc.jobs) {"
        copy["scheduler"] = parts[0] + replacements[0] + parts[1] + replacements[1] + parts[2]
        mutations.append((label, copy))
    for label, key, old, new in [
        ("tick-refresh-removed", "scheduler", "    await this.load()\n    if (!leaseHeld)", "    if (!leaseHeld)"),
        ("tick-reverses-candidates", "scheduler", "    for (const candidate of candidates) {", "    candidates.reverse()\n    for (const candidate of candidates) {"),
        ("prepend-occurrence", "reservation", "latest.occurrences.push(record)", "latest.occurrences.unshift(record)"),
        ("reserve-method-disconnected", "engine", "_reserve: reserveOccurrence", "_reserve: unrelatedReservation"),
    ]:
        copy = dict(sources)
        copy[key] = replace_once(copy[key], old, new)
        mutations.append((label, copy))
    comment_spoof = dict(mutations[0][1])
    comment_spoof["scheduler"] += "\n// " + ordered + "\n"
    mutations.append(("comment-cannot-spoof-tick-wiring", comment_spoof))
    outcomes = []
    for label, mutant in mutations:
        try:
            structural(mutant)
        except AssertionError as error:
            outcomes.append({"mutation": label, "detected": True, "reason": str(error)})
        else:
            raise AssertionError(f"Structural negative control survived: {label}")
    return outcomes
