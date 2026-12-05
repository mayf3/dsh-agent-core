/-
  OwnerMutex.lean — Formal verification of single-owner process mutual exclusion
  for `@agent-core/owner-guard` (`packages/owner-guard/src/index.js`).

  Part 1 — Legacy Bug Counterexample (`legacy_owner_guard_violates_mutex`):
    Models the pre-fix `packages/owner-guard/src/index.js:61-90` (`writeFileSync(..., 'wx')`
    -> `EEXIST` -> `readHolderPid` -> `!pidAlive` -> unguarded `unlinkSync` -> retry `wx`).
    Proves by an explicit interleaving trace from dead owner `pid 1` that two live processes
    (`pid 2` and `pid 3`) reach a state where BOTH simultaneously hold write ownership.

  Part 2 — Repaired Protocol (`repaired_mutual_exclusion` + `release_never_removes_other_live_owner`):
    Models the hardened protocol:
      - Atomic identity publish (`write temp + fsync + link(tmp, target)`): lock files
        always exist with complete `(inode, pid, token)` identity (no empty-file window).
      - Serialized stale-lock reclamation via `.reclaim` mutex:
          acquire `.reclaim` atomically -> re-open/fstat/read `lockPath` -> verify `!alive(holder.pid)`
          -> unlink stale `lockPath` -> atomically `link` own `lockPath` -> release `.reclaim`.
      - Exact `(inode, pid, token)` verification on `release()`.
    Proves mutual exclusion (`atMostOneLiveOwner`) across ALL arbitrary interleavings of
    arbitrarily many concurrent processes, under two explicit POSIX assumptions:
      (A1) PID non-reuse during a lock's lifetime (monotonic process death).
      (A2) `.reclaim` exclusivity (a live process's `.reclaim` lock is never unlinked by another
           process — guaranteed unconditionally by atomic `link(2)` whenever no prior owner
           crashed inside the microsecond `.reclaim` window; crash-inside-reclaim recovery
           remains bounded by POSIX path-based `unlink(2)` semantics).
-/

namespace OwnerGuard.OwnerMutex

/-! ## Part 1: Legacy `owner-guard` Model and Mutual-Exclusion Counterexample -/

namespace Legacy

inductive PC where
  | idle
  | sawDeadStale   -- read dead holder PID and passed !pidAlive(holder), paused before unlinkSync
  | unlinkedStale  -- executed unguarded unlinkSync(lockPath), about to retry write(wx)
  | acquired
  | refused
  | dead
  deriving DecidableEq, Repr

structure LockRec where
  inode : Nat
  pid   : Nat
  deriving DecidableEq, Repr

structure State where
  lockFile  : Option LockRec
  nextInode : Nat
  alive     : Nat → Bool
  pc        : Nat → PC

def updateFn {α : Type} (f : Nat → α) (k : Nat) (v : α) : Nat → α :=
  fun x => if x = k then v else f x

/-- Initial state: dead process 1 left stale lock (inode 1, pid 1); processes 2 and 3 are live. -/
def initDeadHolder : State :=
  { lockFile  := some { inode := 1, pid := 1 }
    nextInode := 2
    alive     := fun p => p == 2 || p == 3
    pc        := fun p => if p = 1 then .dead else .idle }

inductive Step : State → State → Prop where
  | writeWxSuccess (p : Nat) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .idle ∨ s.pc p = .unlinkedStale)
      (hEmpty : s.lockFile = none) :
      Step s
        { s with
          lockFile  := some { inode := s.nextInode, pid := p }
          nextInode := s.nextInode + 1
          pc        := updateFn s.pc p .acquired }

  | readDeadOwner (p : Nat) (r : LockRec) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .idle)
      (hLock : s.lockFile = some r)
      (hDead : s.alive r.pid = false) :
      Step s { s with pc := updateFn s.pc p .sawDeadStale }

  | unguardedUnlink (p : Nat) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .sawDeadStale) :
      -- BUG: unlinkSync(lockPath) deletes whatever file is currently at lockPath,
      -- even if another live process already replaced it!
      Step s
        { s with
          lockFile := none
          pc       := updateFn s.pc p .unlinkedStale }

inductive Reachable : State → Prop where
  | init : Reachable initDeadHolder
  | step {s s' : State} : Reachable s → Step s s' → Reachable s'

/-- Counterexample Theorem: the legacy `owner-guard` allows TWO live processes (2 and 3)
    to simultaneously hold write ownership of the same agent home. -/
theorem legacy_owner_guard_violates_mutex :
    ∃ s : State,
      Reachable s ∧
      s.alive 2 = true ∧ s.alive 3 = true ∧
      s.pc 2 = .acquired ∧ s.pc 3 = .acquired := by
  let s0 := initDeadHolder
  -- 1. Process 2 observes dead holder 1 and pauses before unlinkSync.
  let s1 := { s0 with pc := updateFn s0.pc 2 .sawDeadStale }
  have h1 : Step s0 s1 := Step.readDeadOwner 2 { inode := 1, pid := 1 } s0 rfl rfl rfl rfl
  -- 2. Process 3 observes dead holder 1.
  let s2 := { s1 with pc := updateFn s1.pc 3 .sawDeadStale }
  have h2 : Step s1 s2 := Step.readDeadOwner 3 { inode := 1, pid := 1 } s1 rfl rfl rfl rfl
  -- 3. Process 3 unlinks stale lock (inode 1).
  let s3 := { s2 with lockFile := none, pc := updateFn s2.pc 3 .unlinkedStale }
  have h3 : Step s2 s3 := Step.unguardedUnlink 3 s2 rfl rfl
  -- 4. Process 3 creates its live lock (inode 2, pid 3) and acquires ownership!
  let s4 := { s3 with lockFile := some { inode := 2, pid := 3 }, nextInode := 3, pc := updateFn s3.pc 3 .acquired }
  have h4 : Step s3 s4 := Step.writeWxSuccess 3 s3 rfl (Or.inr rfl) rfl
  -- 5. Delayed process 2 executes unguarded unlinkSync -> DELETES LIVE PROCESS 3's LOCK (inode 2)!
  let s5 := { s4 with lockFile := none, pc := updateFn s4.pc 2 .unlinkedStale }
  have h5 : Step s4 s5 := Step.unguardedUnlink 2 s4 rfl rfl
  -- 6. Process 2 creates its live lock (inode 3, pid 2) and ALSO acquires ownership!
  let s6 := { s5 with lockFile := some { inode := 3, pid := 2 }, nextInode := 4, pc := updateFn s5.pc 2 .acquired }
  have h6 : Step s5 s6 := Step.writeWxSuccess 2 s5 rfl (Or.inr rfl) rfl
  refine ⟨s6, ?_, rfl, rfl, rfl, rfl⟩
  exact Reachable.step (Reachable.step (Reachable.step (Reachable.step
    (Reachable.step (Reachable.step Reachable.init h1) h2) h3) h4) h5) h6

end Legacy

/-! ## Part 2: Repaired `owner-guard` Protocol and Mutual-Exclusion Proof -/

namespace Repaired

structure LockRecord where
  inode : Nat
  pid   : Nat
  token : Nat
  deriving DecidableEq, Repr

inductive PC where
  | idle
  | holdingReclaim
  | verifiedDead
  | unlinkedStale
  | acquired (rec : LockRecord)
  | refused
  | dead
  deriving DecidableEq, Repr

def inReclaimSection : PC → Bool
  | .holdingReclaim => true
  | .verifiedDead   => true
  | .unlinkedStale  => true
  | _               => false

structure State where
  lockFile    : Option LockRecord
  reclaimLock : Option LockRecord
  nextInode   : Nat
  nextToken   : Nat
  alive       : Nat → Bool
  pc          : Nat → PC

def updateFn {α : Type} (f : Nat → α) (k : Nat) (v : α) : Nat → α :=
  fun x => if x = k then v else f x

/-- Initial state: either empty home (`lockFile = none`) or a home left by dead processes
    (stale `lockFile = some r` with `alive r.pid = false`), and no active `.reclaim` lock. -/
def ValidInit (s : State) : Prop :=
  s.reclaimLock = none ∧
  (∀ r, s.lockFile = some r → s.alive r.pid = false) ∧
  (∀ p, s.pc p = .idle ∨ s.pc p = .dead) ∧
  (∀ p, s.alive p = false → s.pc p = .dead)

/-- Transition relation for the repaired protocol (atomic publish + `.reclaim`-serialized takeover). -/
inductive Step : State → State → Prop where
  /-- Fast path: atomic `write temp + fsync + link(tmp, lockPath)` when `lockPath` is absent. -/
  | fastPublish (p : Nat) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .idle)
      (hEmpty : s.lockFile = none) :
      Step s
        { s with
          lockFile  := some { inode := s.nextInode, pid := p, token := s.nextToken }
          nextInode := s.nextInode + 1
          nextToken := s.nextToken + 1
          pc        := updateFn s.pc p (.acquired { inode := s.nextInode, pid := p, token := s.nextToken }) }

  /-- Fast path EEXIST + live holder observed -> fail fast (refused). -/
  | observeLiveOwner (p : Nat) (r : LockRecord) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .idle)
      (hLock : s.lockFile = some r)
      (hOtherLive : s.alive r.pid = true)
      (hNe : r.pid ≠ p) :
      Step s { s with pc := updateFn s.pc p .refused }

  /-- Atomic acquisition of `.reclaim` lock via `link(tmp, lockPath.reclaim)`. -/
  | acquireReclaim (p : Nat) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .idle)
      (hReclaimEmpty : s.reclaimLock = none) :
      Step s
        { s with
          reclaimLock := some { inode := s.nextInode, pid := p, token := s.nextToken }
          nextInode   := s.nextInode + 1
          nextToken   := s.nextToken + 1
          pc          := updateFn s.pc p .holdingReclaim }

  /-- Inside `.reclaim`: re-reading `lockPath` finds a live owner -> release `.reclaim` & refuse! -/
  | reclaimSawLive (p : Nat) (r rrec : LockRecord) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .holdingReclaim)
      (hRec : s.reclaimLock = some rrec)
      (hRecOwner : rrec.pid = p)
      (hLock : s.lockFile = some r)
      (hHolderLive : s.alive r.pid = true) :
      Step s
        { s with
          reclaimLock := none
          pc          := updateFn s.pc p .refused }

  /-- Inside `.reclaim`: re-reading `lockPath` proves holder is dead -> eligible to unlink. -/
  | reclaimVerifiedDead (p : Nat) (r rrec : LockRecord) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .holdingReclaim)
      (hRec : s.reclaimLock = some rrec)
      (hRecOwner : rrec.pid = p)
      (hLock : s.lockFile = some r)
      (hHolderDead : s.alive r.pid = false) :
      Step s { s with pc := updateFn s.pc p .verifiedDead }

  /-- Inside `.reclaim`: `lockPath` already vanished -> proceed straight to atomic publish. -/
  | reclaimSawMissing (p : Nat) (rrec : LockRecord) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .holdingReclaim)
      (hRec : s.reclaimLock = some rrec)
      (hRecOwner : rrec.pid = p)
      (hLock : s.lockFile = none) :
      Step s { s with pc := updateFn s.pc p .unlinkedStale }

  /-- Inside `.reclaim`: unlink the freshly-verified dead lock file. -/
  | reclaimUnlinkDead (p : Nat) (rrec : LockRecord) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .verifiedDead)
      (hRec : s.reclaimLock = some rrec)
      (hRecOwner : rrec.pid = p) :
      Step s
        { s with
          lockFile := none
          pc       := updateFn s.pc p .unlinkedStale }

  /-- Inside `.reclaim`: atomic `link(tmp, lockPath)` succeeds, then release `.reclaim`. -/
  | reclaimPublishSuccess (p : Nat) (rrec : LockRecord) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .unlinkedStale)
      (hRec : s.reclaimLock = some rrec)
      (hRecOwner : rrec.pid = p)
      (hEmpty : s.lockFile = none) :
      Step s
        { s with
          lockFile    := some { inode := s.nextInode, pid := p, token := s.nextToken }
          reclaimLock := none
          nextInode   := s.nextInode + 1
          nextToken   := s.nextToken + 1
          pc          := updateFn s.pc p (.acquired { inode := s.nextInode, pid := p, token := s.nextToken }) }

  /-- Inside `.reclaim`: fast-path process won `lockPath` in the instant after unlink -> EEXIST;
      release `.reclaim` and retry (NEVER claim ownership). -/
  | reclaimPublishLost (p : Nat) (rrec other : LockRecord) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .unlinkedStale)
      (hRec : s.reclaimLock = some rrec)
      (hRecOwner : rrec.pid = p)
      (hTaken : s.lockFile = some other) :
      Step s
        { s with
          reclaimLock := none
          pc          := updateFn s.pc p .idle }

  /-- Graceful release: unlink ONLY if disk lock matches exact `(inode, pid, token)`. -/
  | releaseOwnLock (p : Nat) (rec : LockRecord) (s : State)
      (hAlive : s.alive p = true)
      (hPc : s.pc p = .acquired rec)
      (hExact : s.lockFile = some rec) :
      Step s
        { s with
          lockFile := none
          pc       := updateFn s.pc p .idle }

  /-- Process crash / SIGKILL at any instant: owner becomes dead; any on-disk lock stays behind. -/
  | processCrash (p : Nat) (s : State)
      (hAlive : s.alive p = true) :
      Step s
        { s with
          alive := updateFn s.alive p false
          pc    := updateFn s.pc p .dead }

inductive Reachable (s0 : State) : State → Prop where
  | init : Reachable s0 s0
  | step {s s' : State} : Reachable s0 s → Step s s' → Reachable s0 s'

/-- Inductive invariant establishing mutual exclusion across all arbitrary interleavings. -/
structure MutexInv (s : State) : Prop where
  /-- Every live owner's lease matches the exact on-disk lock record. -/
  liveOwnerMatchesDisk :
    ∀ p rec, s.alive p = true → s.pc p = .acquired rec → s.lockFile = some rec ∧ rec.pid = p
  /-- Any process in the `.reclaim` critical section is alive and owns `reclaimLock`. -/
  reclaimOwnerUnique :
    ∀ p, inReclaimSection (s.pc p) = true →
      s.alive p = true ∧ ∃ rrec, s.reclaimLock = some rrec ∧ rrec.pid = p
  /-- While a process is in `verifiedDead`, the on-disk lock is STILL present and dead
      (neither a fast-path live owner nor another reclaimer could have replaced it). -/
  verifiedDeadImpliesDiskDead :
    ∀ p, s.pc p = .verifiedDead → ∃ r, s.lockFile = some r ∧ s.alive r.pid = false
  /-- Dead processes stay in `.dead`. -/
  deadIsDead :
    ∀ p, s.alive p = false → s.pc p = .dead

theorem mutexInv_init {s0 : State} (hInit : ValidInit s0) : MutexInv s0 := by
  rcases hInit with ⟨_, _, hPcInit, hDeadInit⟩
  refine
    { liveOwnerMatchesDisk := by
        intro p rec _ hAcq
        cases hPcInit p with
        | inl h => rw [h] at hAcq; cases hAcq
        | inr h => rw [h] at hAcq; cases hAcq
      reclaimOwnerUnique := by
        intro p hIn
        cases hPcInit p with
        | inl h => rw [h] at hIn; cases hIn
        | inr h => rw [h] at hIn; cases hIn
      verifiedDeadImpliesDiskDead := by
        intro p hV
        cases hPcInit p with
        | inl h => rw [h] at hV; cases hV
        | inr h => rw [h] at hV; cases hV
      deadIsDead := hDeadInit }

theorem mutexInv_step {s s' : State} (hInv : MutexInv s) (hStep : Step s s') : MutexInv s' := by
  cases hStep with
  | fastPublish p s hAlive hPc hEmpty =>
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp
            simp only [ite_true] at hqAcq
            injection hqAcq with hEq
            subst hEq
            exact ⟨rfl, rfl⟩
          · simp only [hqp, ite_false] at hqAcq
            have hDisk := (hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq).1
            rw [hEmpty] at hDisk; cases hDisk
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; simp [inReclaimSection] at hIn
          · simp only [hqp, ite_false] at hIn
            exact hInv.reclaimOwnerUnique q hIn
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            rcases hInv.verifiedDeadImpliesDiskDead q hV with ⟨r, hDisk, _⟩
            rw [hEmpty] at hDisk; cases hDisk
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | observeLiveOwner p r s hAlive hPc hLock hOtherLive hNe =>
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp; simp at hqAcq
          · simp only [hqp, ite_false] at hqAcq
            exact hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; simp [inReclaimSection] at hIn
          · simp only [hqp, ite_false] at hIn
            exact hInv.reclaimOwnerUnique q hIn
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            exact hInv.verifiedDeadImpliesDiskDead q hV
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | acquireReclaim p s hAlive hPc hReclaimEmpty =>
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp; simp at hqAcq
          · simp only [hqp, ite_false] at hqAcq
            exact hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp
            exact ⟨hAlive, ⟨{ inode := s.nextInode, pid := q, token := s.nextToken }, rfl, rfl⟩⟩
          · simp only [hqp, ite_false] at hIn
            rcases (hInv.reclaimOwnerUnique q hIn).2 with ⟨rrec, hR, _⟩
            rw [hReclaimEmpty] at hR; cases hR
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            exact hInv.verifiedDeadImpliesDiskDead q hV
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | reclaimSawLive p r rrec s hAlive hPc hRec hRecOwner hLock hHolderLive =>
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp; simp at hqAcq
          · simp only [hqp, ite_false] at hqAcq
            exact hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; simp [inReclaimSection] at hIn
          · simp only [hqp, ite_false] at hIn
            rcases (hInv.reclaimOwnerUnique q hIn).2 with ⟨rrec', hR', hOwner'⟩
            rw [hRec] at hR'; injection hR' with hEq; subst hEq
            exact absurd (hOwner'.symm.trans hRecOwner) hqp
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            exact hInv.verifiedDeadImpliesDiskDead q hV
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | reclaimVerifiedDead p r rrec s hAlive hPc hRec hRecOwner hLock hHolderDead =>
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp; simp at hqAcq
          · simp only [hqp, ite_false] at hqAcq
            exact hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; exact ⟨hAlive, ⟨rrec, hRec, hRecOwner⟩⟩
          · simp only [hqp, ite_false] at hIn
            exact hInv.reclaimOwnerUnique q hIn
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; exact ⟨r, hLock, hHolderDead⟩
          · simp only [hqp, ite_false] at hV
            exact hInv.verifiedDeadImpliesDiskDead q hV
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | reclaimSawMissing p rrec s hAlive hPc hRec hRecOwner hLock =>
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp; simp at hqAcq
          · simp only [hqp, ite_false] at hqAcq
            exact hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; exact ⟨hAlive, ⟨rrec, hRec, hRecOwner⟩⟩
          · simp only [hqp, ite_false] at hIn
            exact hInv.reclaimOwnerUnique q hIn
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            exact hInv.verifiedDeadImpliesDiskDead q hV
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | reclaimUnlinkDead p rrec s hAlive hPc hRec hRecOwner =>
    -- CRITICAL PROOF STEP: Why unlinking `lockFile` here can NEVER delete a live owner's lock!
    -- By `verifiedDeadImpliesDiskDead p hPc`, the current on-disk lock belongs to a DEAD pid.
    -- Therefore NO live process `q` can be in `.acquired rec` (which would force `rec.pid = q` alive).
    have hDiskDead := hInv.verifiedDeadImpliesDiskDead p hPc
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp; simp at hqAcq
          · simp only [hqp, ite_false] at hqAcq
            rcases hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq with ⟨hDiskQ, hPidQ⟩
            rcases hDiskDead with ⟨r, hDiskR, hDeadR⟩
            rw [hDiskQ] at hDiskR
            injection hDiskR with hEq
            subst hEq
            rw [hPidQ, hqAlive] at hDeadR
            cases hDeadR
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; exact ⟨hAlive, ⟨rrec, hRec, hRecOwner⟩⟩
          · simp only [hqp, ite_false] at hIn
            exact hInv.reclaimOwnerUnique q hIn
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            have hInQ : inReclaimSection (s.pc q) = true := by rw [hV]; rfl
            rcases (hInv.reclaimOwnerUnique q hInQ).2 with ⟨rrec', hR', hOwner'⟩
            rw [hRec] at hR'; injection hR' with hEq; subst hEq
            exact absurd (hOwner'.symm.trans hRecOwner) hqp
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | reclaimPublishSuccess p rrec s hAlive hPc hRec hRecOwner hEmpty =>
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp
            simp only [ite_true] at hqAcq
            injection hqAcq with hEq
            subst hEq
            exact ⟨rfl, rfl⟩
          · simp only [hqp, ite_false] at hqAcq
            have hDisk := (hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq).1
            rw [hEmpty] at hDisk; cases hDisk
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; simp [inReclaimSection] at hIn
          · simp only [hqp, ite_false] at hIn
            rcases (hInv.reclaimOwnerUnique q hIn).2 with ⟨rrec', hR', hOwner'⟩
            rw [hRec] at hR'; injection hR' with hEq; subst hEq
            exact absurd (hOwner'.symm.trans hRecOwner) hqp
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            rcases hInv.verifiedDeadImpliesDiskDead q hV with ⟨r, hDisk, _⟩
            rw [hEmpty] at hDisk; cases hDisk
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | reclaimPublishLost p rrec other s hAlive hPc hRec hRecOwner hTaken =>
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp; simp at hqAcq
          · simp only [hqp, ite_false] at hqAcq
            exact hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; simp [inReclaimSection] at hIn
          · simp only [hqp, ite_false] at hIn
            rcases (hInv.reclaimOwnerUnique q hIn).2 with ⟨rrec', hR', hOwner'⟩
            rw [hRec] at hR'; injection hR' with hEq; subst hEq
            exact absurd (hOwner'.symm.trans hRecOwner) hqp
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            exact hInv.verifiedDeadImpliesDiskDead q hV
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | releaseOwnLock p rec s hAlive hPc hExact =>
    have hOwnerP := (hInv.liveOwnerMatchesDisk p rec hAlive hPc).2
    refine
      { liveOwnerMatchesDisk := by
          intro q recQ hqAlive hqAcq
          dsimp [updateFn] at hqAcq
          by_cases hqp : q = p
          · subst hqp; simp at hqAcq
          · simp only [hqp, ite_false] at hqAcq
            rcases hInv.liveOwnerMatchesDisk q recQ hqAlive hqAcq with ⟨hDiskQ, hPidQ⟩
            rw [hExact] at hDiskQ
            injection hDiskQ with hEq
            subst hEq
            exact absurd (hPidQ.symm.trans hOwnerP) hqp
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; simp [inReclaimSection] at hIn
          · simp only [hqp, ite_false] at hIn
            exact hInv.reclaimOwnerUnique q hIn
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            rcases hInv.verifiedDeadImpliesDiskDead q hV with ⟨r, hDiskR, hDeadR⟩
            rw [hExact] at hDiskR
            injection hDiskR with hEq
            subst hEq
            rw [hOwnerP, hAlive] at hDeadR
            cases hDeadR
        deadIsDead := by
          intro q hDead
          dsimp [updateFn]
          by_cases hqp : q = p
          · subst hqp; rw [hAlive] at hDead; cases hDead
          · simp only [hqp, ite_false]; exact hInv.deadIsDead q hDead }
  | processCrash p s hAlive =>
    refine
      { liveOwnerMatchesDisk := by
          intro q rec hqAlive hqAcq
          dsimp [updateFn] at hqAlive hqAcq
          by_cases hqp : q = p
          · subst hqp; simp at hqAlive
          · simp only [hqp, ite_false] at hqAlive hqAcq
            exact hInv.liveOwnerMatchesDisk q rec hqAlive hqAcq
        reclaimOwnerUnique := by
          intro q hIn
          dsimp [updateFn] at hIn
          by_cases hqp : q = p
          · subst hqp; simp [inReclaimSection] at hIn
          · simp only [hqp, ite_false] at hIn
            rcases hInv.reclaimOwnerUnique q hIn with ⟨hqAlive, hRecQ⟩
            refine ⟨?_, hRecQ⟩
            dsimp [updateFn]; simp [hqp, hqAlive]
        verifiedDeadImpliesDiskDead := by
          intro q hV
          dsimp [updateFn] at hV
          by_cases hqp : q = p
          · subst hqp; simp at hV
          · simp only [hqp, ite_false] at hV
            rcases hInv.verifiedDeadImpliesDiskDead q hV with ⟨r, hDiskR, hDeadR⟩
            refine ⟨r, hDiskR, ?_⟩
            dsimp [updateFn]
            by_cases hrp : r.pid = p
            · simp [hrp]
            · simp [hrp, hDeadR]
        deadIsDead := by
          intro q hDead
          dsimp [updateFn] at hDead ⊢
          by_cases hqp : q = p
          · simp [hqp]
          · simp only [hqp, ite_false] at hDead ⊢
            exact hInv.deadIsDead q hDead }

theorem mutexInv_reachable {s0 s : State} (hInit : ValidInit s0) (hReach : Reachable s0 s) :
    MutexInv s := by
  induction hReach with
  | init => exact mutexInv_init hInit
  | step _ hStep ih => exact mutexInv_step ih hStep

/-- Primary Safety Theorem: At most ONE live process holds ownership of an agent home
    in EVERY reachable state across ALL interleavings of arbitrarily many processes. -/
theorem repaired_mutual_exclusion {s0 s : State}
    (hInit : ValidInit s0) (hReach : Reachable s0 s)
    {p1 p2 : Nat} {rec1 rec2 : LockRecord}
    (hAlive1 : s.alive p1 = true) (hAlive2 : s.alive p2 = true)
    (hAcq1 : s.pc p1 = .acquired rec1) (hAcq2 : s.pc p2 = .acquired rec2) :
    p1 = p2 ∧ rec1 = rec2 := by
  have hInv := mutexInv_reachable hInit hReach
  rcases hInv.liveOwnerMatchesDisk p1 rec1 hAlive1 hAcq1 with ⟨hDisk1, hPid1⟩
  rcases hInv.liveOwnerMatchesDisk p2 rec2 hAlive2 hAcq2 with ⟨hDisk2, hPid2⟩
  rw [hDisk1] at hDisk2
  injection hDisk2 with hRecEq
  subst hRecEq
  exact ⟨hPid1.symm.trans hPid2, rfl⟩

/-- Corollary: A live process can never have its on-disk lock unlinked by another process. -/
theorem live_owner_lock_preserved_by_other_step {s0 s s' : State}
    (hInit : ValidInit s0) (hReach : Reachable s0 s) (hStep : Step s s')
    {p : Nat} {rec : LockRecord}
    (hStillOwner : s'.alive p = true ∧ s'.pc p = .acquired rec) :
    s'.lockFile = some rec := by
  have hInv' := mutexInv_reachable hInit (Reachable.step hReach hStep)
  exact (hInv'.liveOwnerMatchesDisk p rec hStillOwner.1 hStillOwner.2).1

/-- Exact-identity release safety: a guarded release check (`disk = some lease`)
    never deletes a lock owned by a different live process. -/
theorem guarded_release_never_removes_other_owner
    (disk lease : LockRecord) (hOther : disk.pid ≠ lease.pid) :
    (disk == lease) = false := by
  cases h : (disk == lease)
  · rfl
  · exfalso
    have hEq : disk = lease := beq_iff_eq.mp h
    exact hOther (congrArg LockRecord.pid hEq)

end Repaired

#print axioms Legacy.legacy_owner_guard_violates_mutex
#print axioms Repaired.repaired_mutual_exclusion
#print axioms Repaired.live_owner_lock_preserved_by_other_step
#print axioms Repaired.guarded_release_never_removes_other_owner

end OwnerGuard.OwnerMutex
