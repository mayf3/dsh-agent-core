"""Offline Lean checks and executable counterexamples for late Router settlement."""
from pathlib import Path
import os
import re
import subprocess

SOURCE = Path(__file__).with_name('LateSettlement.lean').read_text(encoding='utf-8')
LEAN = Path(os.environ.get('LEAN', Path.home() / '.elan/toolchains/leanprover--lean4---v4.19.0/bin/lean'))
NAMES = ['exact', 'ordinaryExact', 'exitNotResult', 'positiveRequiresExactEnd',
         'changedReceiptRefused', 'downgradeRefused', 'respectsDelay', 'cannotSettleOnVersion',
         'lateReceipt', 'newerObservationWins', 'restartAfterRead', 'reviewDoesNotReopen', 'priorStuck',
         'oldReviewNeedsOutcome', 'noReplayOnExit', 'independentStale', 'otherVetoStands']


def require(cond, why):
    if not cond:
        raise ValueError(why)


def run(text, refute=False):
    p = subprocess.run([str(LEAN), '--stdin', '-DwarningAsError=true'], input=text,
                       text=True, capture_output=True, timeout=60)
    require(not p.stderr, p.stderr)
    if refute:
        require(p.returncode == 1 and p.stdout.count('error:') == 1
                and "error: tactic 'decide' proved that the proposition" in p.stdout
                and p.stdout.strip().endswith('is false'), 'expected false proposition: ' + p.stdout)
    else:
        require(p.returncode == 0, p.stdout)
    return p.stdout


def audit():
    require(LEAN.is_absolute(), 'absolute local Lean binary required')
    require(re.findall(r'^(?:theorem|lemma) (\w+)', SOURCE, re.M) == NAMES, 'theorem list')
    require(SOURCE.startswith('import Std\n') and not re.search(
        r'\b(sorry|admit|axiom|unsafe|native_decide|implemented_by|extern|run_tac)\b|'
        r'^\s*(?:#|macro |elab |opaque |syntax |attribute )', SOURCE, re.M), 'unexpected declaration')
    names = ['LateSettlement.' + n for n in NAMES]
    out = run(SOURCE + ''.join('#print axioms ' + n + '\n' for n in names))
    checked = []
    for row in out.splitlines():
        match = re.fullmatch(r"'([^']+)' (?:does not depend on any axioms|depends on axioms: \[([^\]]*)\])", row)
        require(match, row)
        deps = match[2].split(', ') if match[2] else []
        require(set(deps) <= {'propext', 'Classical.choice', 'Quot.sound'}, row)
        checked.append(match[1])
    require(checked == names, 'incomplete axiom check')
    print(out, end='')


def mutations():
    definitions = SOURCE.split('theorem exact', 1)[0]
    sample = SOURCE.split('def delayed', 1)[1].split('theorem priorStuck', 1)[0]
    for name, guard, field, answer in [
        ('old active loop', 'permitted s && s.activeDelivery', 'now := 2100', 'true'),
        ('early read', 'permitted s &&', 'now := 2009', 'false'),
        ('terminal rewrite', 's.activeDelivery &&', 'activeDelivery := false', 'false'),
        ('wrong turn', 'positive s.before &&', 'before := .foreignReceipt, after := .foreignReceipt', 'false'),
        ('unverified read', 'decide (s.target = .stillCurrent) &&', 'target := .unavailable', 'false'),
        ('lost read CAS', 's.readbackWon &&', 'readbackWon := false', 'false'),
        ('changed fence', 'decide (s.after = s.before) &&', 'after := .fenced', 'false'),
        ('success became failure', 'decide (s.after = s.before) &&', 'after := .snapshot failure', 'false'),
        ('legacy downgrade', 'decide (s.after = s.before) &&', 'after := .legacy 1', 'false'),
        ('newer revision', 'decide (s.currentRevision = s.readRevision) &&', 'currentRevision := 3', 'false'),
        ('stale attempt', '&& s.verdictWon', 'verdictWon := false', 'false'),
    ]:
        require(definitions.count(guard) == 1, name)
        probe = 'def delayed' + sample + 'example : ended { delayed with ' + field + ' } = ' + answer
        probe += ' := by decide\nend LateSettlement\n'
        run(definitions + probe)
        run(definitions.replace(guard, 'false' if answer == 'true' else '') + probe, refute=True)
        print('refuted:', name)


def receipt_mutations():
    definitions = SOURCE.split('theorem exact', 1)[0]
    for name, guard, sample in [
        ('process exit mistaken for result', 'positive a && ', '.terminationOnly .terminationOnly'),
        ('changed verdict', ' && decide (a = b)', '(.snapshot success) (.snapshot failure)'),
    ]:
        require(definitions.count(guard) == 1, name)
        probe = 'example : ordinary ' + sample + ' .stillCurrent = .unknown := by decide\nend LateSettlement\n'
        run(definitions + probe)
        weaker = ' && positive b' if guard.startswith(' &&') else ''
        run(definitions.replace(guard, weaker) + probe, refute=True)
        print('refuted:', name)
    for label, field, original, mutation in [
        ('empty outcomes', 'direct := none, result := none, exactEnd := none', '| _, _ => false', '| _, _ => true'),
        ('exit alone', 'direct := none, result := none, stopped := .childExit', '| _, _ => false', '| _, _ => true'),
        ('two outcomes', 'late := some true', '| _, _ => false', '| _, _ => true'),
        ('wrong result', 'result := some (false, false)', 'decide (r.result = some (false, v)) &&', ''),
        ('no exact end', 'exactEnd := none', 'decide (r.exactEnd = some v) &&', ''),
        ('missing termination', 'stopped := .absent', 'decide (r.stopped = .terminalIdle)', 'true'),
    ]:
        require(original in definitions, label)
        probe = 'example : validReceipt { success with ' + field + ' } = false := by decide\nend LateSettlement\n'
        run(definitions + probe)
        run(definitions.replace(original, mutation, 1) + probe, refute=True)
        print('refuted:', label)


def replay_mutations():
    definitions = SOURCE.split('theorem exact', 1)[0]
    for name, guard, replacement, case, answer in [
        ('consume old no-submission label', 'decide (s.label = .noSubmission)', 'false',
         '(replayReview 0 false) .terminationOnly true', 'false'),
        ('forget prior review on supersession', 's.reconciledAt.isSome', 'false',
         '(replayReview 0 true) .terminationOnly true', 'false'),
        ('mistake independent stale for reviewed', 's.reconciledAt.isSome', 'true',
         '(supersede ⟨.active, none⟩) .terminationOnly true', 'true'),
        ('drop a verified result', '!fastSource s || positive turn', '!fastSource s && positive turn',
         '(replayReview 1 true) (.snapshot success) true', 'true'),
        ('ignore separate veto', 'otherGates &&', 'otherGates ||',
         '(replayReview 1 true) (.snapshot failure) false', 'false'),
    ]:
        require(definitions.count(guard) == 1, name)
        probe = 'example : keepContinuation ' + case + ' = ' + answer + ' := by decide\nend LateSettlement\n'
        run(definitions + probe)
        run(definitions.replace(guard, replacement) + probe, refute=True)
        print('refuted:', name)


if __name__ == '__main__':
    audit()
    replay_mutations()
    mutations()
    receipt_mutations()
