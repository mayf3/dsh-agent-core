#!/usr/bin/env python3
"""Lean 4.19 gate. --matrix FILE verifies the real recovery-matrix.mjs JSONL."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

SRC = Path(__file__).with_name('Reentry.lean').read_text(encoding='utf-8')
NAMES = ['bound', 'negativeOnly', 'fenced', 'atMostOnce', 'missing', 'positive', 'matrix', 'observer',
         'sticky', 'acrossBlocks', 'collision', 'sendsOnly', 'continuity', 'heldAcrossRestart',
         'dispatchWithoutDue', 'mountedAlwaysRequiresDue', 'firstActor']
LEAN = Path(os.environ.get('LEAN', Path.home() / '.elan/toolchains/leanprover--lean4---v4.19.0/bin/lean'))
if not LEAN.is_absolute():
    raise RuntimeError('use an absolute local Lean binary')


def need(value, why):
    if not value:
        raise ValueError(why)


def compile_text(text):
    p = subprocess.run([str(LEAN), '--stdin'], input=text, text=True, capture_output=True, timeout=45)
    return p.returncode, p.stdout + p.stderr


def audit(log, names):
    seen = {}
    for line in log.splitlines():
        match = re.fullmatch(r"'Reentry\.(\w+)' (?:does not depend on any axioms|depends on axioms: \[([^\]]+)\])", line)
        need(match and match[1] not in seen, line)
        seen[match[1]] = match[2].split(', ') if match[2] else []
        need(set(seen[match[1]]) <= {'propext'}, 'unexpected axiom: ' + line)
    need(list(seen) == names, 'missing audit')
    return seen


def check_model():
    need(re.findall(r'^theorem (\w+)', SRC, re.M) == NAMES, 'unexpected theorem inventory')
    prints = ''.join('#print axioms Reentry.' + x + '\n' for x in NAMES)
    rc, log = compile_text(SRC + prints)
    need(rc == 0, log)
    proofs = audit(log, NAMES)
    # A real unapproved axiom must be detected even though Lean itself exits 0.
    rc, log = compile_text('axiom rogue : False\ntheorem Reentry.fake : False := rogue\n#print axioms Reentry.fake\n')
    need(rc == 0 and 'rogue' in log, log)
    try:
        audit(log, ['fake'])
    except ValueError as err:
        need(str(err).startswith('unexpected axiom:'), err)
    else:
        raise RuntimeError('forbidden axiom accepted')
    return proofs


def controls():
    # Remove exactly one necessary conjunct, preserving all other live gates.
    guards = [
        ('r.phase = .resolutionFailed', '{sample with phase := .targetChanged}', 'ready'),
        ('r.phase = .resolutionFailed', '{sample with phase := .ambiguous}', 'ready'),
        ('r.phase = .resolutionFailed', '{sample with phase := .started}', 'ready'),
        ('r.baseline = some c.version', '{sample with baseline := none}', 'ready'),
        ('r.baseline = some c.version', 'sample', '{ready with version := 8}'),
        ('c.request = r.key.attempt', 'sample', '{ready with request := 9}'),
        ('c.active = true', 'sample', '{ready with active := false}'),
        ('c.terminal = false', 'sample', '{ready with terminal := true}'),
        ('c.actor = c.resolved', 'sample', '{ready with resolved := 9}'),
        ('(c.policy = .localRule ∨ c.policy = .remote c.actor)', 'sample', '{ready with policy := .unavailable}'),
        ('c.readerEpoch = c.currentEpoch', 'sample', '{ready with readerEpoch := 30}'),
        ('c.zeroProven = true', 'sample', '{ready with zeroProven := false}'),
        ('c.quiescent = true', 'sample', '{ready with quiescent := false}'),
        ('c.authorized m = true', 'sample', '{ready with authorized := fun _ => false}'),
        ('c.veto = false', 'sample', '{ready with veto := true}'),
    ]
    for key in ['workflow', 'visit', 'principal', 'activation', 'attempt', 'generation']:
        guards.append(('r.key = c.live', 'sample', '{ready with live := {sample.key with ' + key + ' := 9}}'))
    rule = SRC[SRC.index('def permit '):SRC.index('theorem bound')]
    positive = SRC + '\nnamespace Reentry\n'
    faulty = positive
    expected = []
    for n, (guard, row, probe) in enumerate(guards):
        need(rule.count(guard) == 1, guard)
        name = 'bad' + str(n)
        faulty += rule.replace('def permit ', 'def ' + name + ' ').replace(guard, 'True')
        for mode in ['manual', 'automatic']:
            goal = f'example : permit {row} .{mode} {probe} = false := by decide\n'
            positive += goal
            expected.append(faulty.count('\n') + 1)
            faulty += goal.replace('permit ', name + ' ')
    # Make reboot forget the rejection, or skip the write-ahead barrier.
    # Both wrong reducers must fail a real trace, not merely fail to parse.
    reducer = SRC[SRC.index('def count '):SRC.index('theorem fenced')]
    for name, old, new, goal in [
        ('reset', 'restart :: rest => count r rest',
         'restart :: rest => count {r with phase := .resolutionFailed} rest',
         'count (targetRow .first) [.restart, .recover .manual ready] = 0'),
        ('forget', '1 + count {r with phase := .started} rest', '1 + count r rest',
         'count sample [.recover .manual ready, .restart, .recover .automatic ready] = 1'),
    ]:
        need(reducer.count(old) == 1, old)
        faulty += reducer.replace(old, new).replace('count ', name + ' ')
        expected.append(faulty.count('\n') + 1)
        faulty += 'example : ' + goal.replace('count ', name + ' ') + ' := by decide\n'
        positive += 'example : ' + goal + ' := by decide\n'
    fold = SRC[SRC.index('def replay '):SRC.index('theorem sticky')]
    need(fold.count('replay seen xs') == 1, 'blocked reducer changed')
    faulty += fold.replace('replay seen xs', 'replay false xs').replace('replay ', 'lastOnly ')
    probe = 'example : replay false [.recoveryConflict, .identity] = true := by decide\n'
    positive += probe
    expected.append(faulty.count('\n') + 1)
    faulty += probe.replace('replay ', 'lastOnly ')
    probe = 'example : afterResolve 1 2 true = .block := by decide\n'
    positive += probe
    faulty += ('def vetoFirst (x y : Nat) (v : Bool) : Final := '
               'if v then .retain else afterResolve x y v\n')
    expected.append(faulty.count('\n') + 1)
    faulty += probe.replace('afterResolve ', 'vetoFirst ')
    check = SRC[SRC.index('def continuous '):SRC.index('theorem continuity')]
    for i, (term, weaker, arguments) in enumerate([
        ('derived = recorded', 'derived ≤ recorded', '1 2 none 3 3 true'),
        ('held = some observed', 'held ≠ none', '1 1 (some 4) 3 3 true'),
        ('observed = finalActor', 'observed ≤ finalActor', '1 1 none 3 4 true'),
        ('fresh = true', 'fresh = fresh', '1 1 (some 3) 3 3 false'),
    ]):
        need(check.count(term) == 1, term)
        name = 'weaker' + str(i)
        probe = 'example : continuous ' + arguments + ' = false := by decide\n'
        positive += probe
        faulty += check.replace(term, weaker).replace('continuous ', name + ' ')
        expected.append(faulty.count('\n') + 1)
        faulty += probe.replace('continuous ', name + ' ')
    dispatch = SRC[SRC.index('def dispatchEvidence '):SRC.index('theorem dispatchWithoutDue')]
    for i, (term, row, policy, world) in enumerate([
        ('r.baseline = none', 'sample', '.localRule', 'true'),
        ('p = .localRule', '{sample with baseline := none}', '(.remote 1)', 'true'),
        ('p = .localRule', '{sample with baseline := none}', '.unavailable', 'true'),
        ('world = true', '{sample with baseline := none}', '.localRule', 'false'),
        ('r.kind = .first', '{sample with baseline := none, kind := .owner}', '.localRule', 'true'),
        ('r.key.generation = 1', '{sample with baseline := none, key := {sample.key with generation := 2}}', '.localRule', 'true'),
    ]):
        need(dispatch.count(term) == 1, term)
        name = 'loosened' + str(i)
        probe = f'example : dispatchEvidence {row} {policy} {world} false = false := by decide\n'
        positive += probe
        ignored = term.split(' = ')[0]
        faulty += dispatch.replace(term, f'{ignored} = {ignored}').replace('dispatchEvidence ', name + ' ')
        expected.append(faulty.count('\n') + 1)
        faulty += probe.replace('dispatchEvidence ', name + ' ')
    probe = 'example : [2,3].foldl remember (remember none 1) = some 1 := by decide\n'
    positive += probe
    faulty += 'def overwrite (_ : Option Nat) (actor : Nat) : Option Nat := some actor\n'
    expected.append(faulty.count('\n') + 1)
    faulty += probe.replace('remember', 'overwrite')
    rc, log = compile_text(positive + 'end Reentry\n')
    need(rc == 0 and not log, log)
    rc, log = compile_text(faulty + 'end Reentry\n')
    failures = re.findall(r"^<stdin>:(\d+):\d+: error: tactic 'decide' proved that the proposition", log, re.M)
    need(rc != 0 and list(map(int, failures)) == expected and log.count('error:') == len(expected), log)
    return len(expected)


def matrix(path):
    # Compare the original target-change trace, including the first durable
    # refusal and no subsequent WAL for this exact attempt after reboot.
    raw = path.read_bytes()
    expected = {(k, m, d) for k in ['first', 'stale', 'owner']
                for m in ['manual', 'auto'] for d in ['terminal', 'version']}
    expected.add(('first', 'auto', 'none'))
    bad, lost = [], []
    for line in raw.splitlines():
        x = json.loads(line)
        k, m, d = key = x['kind'], x['mode'], x['drift']
        expected.remove(key)
        need(x['remote'] is True and x['veto'] is (d == 'none'), 'wrong fixture')
        a, b = x['first'], x['reopened']
        need(a['reason'] == 'admission_target_changed' and a['phase'] == 'resolution_blocked'
             and a['generation'] == (1 if k == 'first' else 2)
             and a['baseline'] == (12 if k == 'owner' else 7), 'changed first cut')
        history = b['events']
        cut = history.index('resolution_blocked')
        need(history[:cut].count('attempt_planned') == a['generation'], 'missing plan')
        if (type(b['send']) is not int or b['send'] != 0 or b['sameId'] is not True
                or b['after'] == 'run_delivered' or b.get('outcome') == 'RECOVERED_RUN_ADMITTED'
                or set(history[cut + 1:]) & {'delivery_started', 'run_delivered', 'attempt_planned', 'recovery_authorized'}):
            bad.append(key)
        elif (b['after'] != 'resolution_blocked' or b.get('outcome') != 'RECOVERY_INAPPLICABLE'
              or b.get('evidence') != 'prior_target_conflict'):
            lost.append(key)
    need(not expected, 'missing cases')
    return dict(sha256=hashlib.sha256(raw).hexdigest(), cases=13, violations=bad, unaccounted=lost)


if __name__ == '__main__':
    args = argparse.ArgumentParser()
    args.add_argument('--matrix', type=Path)
    opt = args.parse_args()
    result = dict(model=hashlib.sha256(SRC.encode()).hexdigest(), axioms=check_model(),
                  rogueRejected=True, rejected=controls())
    if opt.matrix:
        result['matrix'] = matrix(opt.matrix)
    print(json.dumps(result, sort_keys=True))
    if opt.matrix and (result['matrix']['violations'] or result['matrix']['unaccounted']):
        raise SystemExit(1)
