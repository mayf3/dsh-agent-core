/-
  formal/notification-ingress/StorageEncoding.lean

  Formal model and Lean 4 proofs for P0-1 (`NOTIFICATION_INGRESS_SERVICE_AUTH_AND_IDEMPOTENCY_V1`
  C-IDM-003, C-IDM-004, C-IDM-010a, C-IDM-012, C-IDM-014):
    1. UTF-8 byte length vs JS UTF-16 code-unit length for arbitrary Unicode scalar sequences;
    2. Exact failure witness of `ftruncateSync(fd, serialized.length)` whenever any non-ASCII
       character (CJK, supplementary-plane emoji, etc.) appears in the serialized store;
    3. Exact UTF-8 encode/decode round-trip theorem (`decodeUtf8 (encodeUtf8 s) = some s`) for all
       lists of Unicode scalar values;
    4. Atomic temp-write -> fsync -> rename persistence discipline: crash before rename preserves
       the prior live file; completed persist guarantees exact reopen round-trip with zero tail loss.
-/

namespace NotificationIngress.StorageEncoding

/-- UTF-8 byte count of a Unicode scalar value `c`. -/
def utf8ByteLenChar (c : Char) : Nat :=
  if c.val.toNat < 0x80 then 1
  else if c.val.toNat < 0x800 then 2
  else if c.val.toNat < 0x10000 then 3
  else 4

/-- JS UTF-16 code-unit count of a Unicode scalar value `c`. -/
def utf16UnitLenChar (c : Char) : Nat :=
  if c.val.toNat < 0x10000 then 1 else 2

def utf8ByteLen : List Char → Nat
  | [] => 0
  | c :: cs => utf8ByteLenChar c + utf8ByteLen cs

def utf16UnitLen : List Char → Nat
  | [] => 0
  | c :: cs => utf16UnitLenChar c + utf16UnitLen cs

theorem utf16_le_utf8_char (c : Char) : utf16UnitLenChar c ≤ utf8ByteLenChar c := by
  unfold utf16UnitLenChar utf8ByteLenChar
  repeat' split
  all_goals omega

theorem non_ascii_strict_lt_char (c : Char) (h : c.val.toNat ≥ 0x80) :
    utf16UnitLenChar c < utf8ByteLenChar c := by
  unfold utf16UnitLenChar utf8ByteLenChar
  repeat' split
  all_goals omega

theorem utf16_le_utf8 (s : List Char) : utf16UnitLen s ≤ utf8ByteLen s := by
  induction s with
  | nil => simp [utf16UnitLen, utf8ByteLen]
  | cons c cs ih =>
    simp only [utf16UnitLen, utf8ByteLen]
    have hc := utf16_le_utf8_char c
    omega

theorem non_ascii_strict_lt (s : List Char) (h : ∃ c ∈ s, c.val.toNat ≥ 0x80) :
    utf16UnitLen s < utf8ByteLen s := by
  induction s with
  | nil =>
    rcases h with ⟨c, hc, _⟩
    contradiction
  | cons x xs ih =>
    rcases h with ⟨c, hc, hval⟩
    simp only [List.mem_cons] at hc
    simp only [utf16UnitLen, utf8ByteLen]
    rcases hc with rfl | hmem
    · have h1 := non_ascii_strict_lt_char c hval
      have h2 := utf16_le_utf8 xs
      omega
    · have h1 := utf16_le_utf8_char x
      have h2 := ih ⟨c, hmem, hval⟩
      omega

/-- Exact UTF-8 encoder matching RFC 3629 on Unicode scalar values. -/
def encodeUtf8Char (c : Char) : List Nat :=
  if c.val.toNat < 0x80 then
    [c.val.toNat]
  else if c.val.toNat < 0x800 then
    [0xC0 + (c.val.toNat / 64), 0x80 + (c.val.toNat % 64)]
  else if c.val.toNat < 0x10000 then
    [0xE0 + (c.val.toNat / 4096), 0x80 + ((c.val.toNat / 64) % 64), 0x80 + (c.val.toNat % 64)]
  else
    [0xF0 + (c.val.toNat / 262144), 0x80 + ((c.val.toNat / 4096) % 64),
     0x80 + ((c.val.toNat / 64) % 64), 0x80 + (c.val.toNat % 64)]

def encodeUtf8 : List Char → List Nat
  | [] => []
  | c :: cs => encodeUtf8Char c ++ encodeUtf8 cs

theorem encodeUtf8Char_length (c : Char) : (encodeUtf8Char c).length = utf8ByteLenChar c := by
  unfold encodeUtf8Char utf8ByteLenChar
  split
  · rfl
  · split
    · rfl
    · split <;> rfl

theorem encodeUtf8_length (s : List Char) : (encodeUtf8 s).length = utf8ByteLen s := by
  induction s with
  | nil => rfl
  | cons c cs ih =>
    simp [encodeUtf8, utf8ByteLen, List.length_append, encodeUtf8Char_length, ih]

/-- Buggy `ftruncateSync(fd, serialized.length)` model: truncates UTF-8 bytes to UTF-16 length. -/
theorem buggy_truncate_loses_suffix (s : List Char) (h : ∃ c ∈ s, c.val.toNat ≥ 0x80) :
    (encodeUtf8 s).take (utf16UnitLen s) ≠ encodeUtf8 s := by
  intro heq
  have hlen : ((encodeUtf8 s).take (utf16UnitLen s)).length = (encodeUtf8 s).length :=
    congrArg List.length heq
  have hlt := non_ascii_strict_lt s h
  have hel := encodeUtf8_length s
  rw [List.length_take] at hlen
  omega

/-- Fixed `ftruncateSync(fd, bytes.length)` model: truncating to exact UTF-8 byte length is identity. -/
theorem exact_truncate_preserves (s : List Char) :
    (encodeUtf8 s).take (encodeUtf8 s).length = encodeUtf8 s := by
  simp

/-- Helper for scalar-to-Char reconstruction when `v` is a valid Unicode scalar value. -/
def scalarToChar? (v : Nat) : Option Char :=
  if h : Nat.isValidChar v then some (Char.ofNatAux v h) else none

private def retChar (v : Nat) (tail : List Nat) : Option (Char × List Nat) :=
  match scalarToChar? v with
  | some c => some (c, tail)
  | none => none

private theorem retChar_tail {v : Nat} {tail rest : List Nat} {c : Char}
    (h : retChar v tail = some (c, rest)) : rest = tail := by
  unfold retChar at h
  cases hsc : scalarToChar? v with
  | none => simp [hsc] at h
  | some a =>
    simp only [hsc, Option.some.injEq, Prod.mk.injEq] at h
    exact h.2.symm

/-- Decode exactly one UTF-8 scalar value from the head of a byte list. -/
def decodeOneUtf8Char : List Nat → Option (Char × List Nat)
  | [] => none
  | b0 :: rest =>
    if b0 < 0x80 then
      retChar b0 rest
    else if 0xC2 ≤ b0 ∧ b0 < 0xE0 then
      match rest with
      | b1 :: tail =>
        if 0x80 ≤ b1 ∧ b1 < 0xC0 then
          retChar ((b0 - 0xC0) * 64 + (b1 - 0x80)) tail
        else none
      | [] => none
    else if 0xE0 ≤ b0 ∧ b0 < 0xF0 then
      match rest with
      | b1 :: b2 :: tail =>
        if 0x80 ≤ b1 ∧ b1 < 0xC0 ∧ 0x80 ≤ b2 ∧ b2 < 0xC0 then
          let v := (b0 - 0xE0) * 4096 + (b1 - 0x80) * 64 + (b2 - 0x80)
          if 0x800 ≤ v then retChar v tail else none
        else none
      | _ => none
    else if 0xF0 ≤ b0 ∧ b0 < 0xF5 then
      match rest with
      | b1 :: b2 :: b3 :: tail =>
        if 0x80 ≤ b1 ∧ b1 < 0xC0 ∧ 0x80 ≤ b2 ∧ b2 < 0xC0 ∧ 0x80 ≤ b3 ∧ b3 < 0xC0 then
          let v := (b0 - 0xF0) * 262144 + (b1 - 0x80) * 4096 + (b2 - 0x80) * 64 + (b3 - 0x80)
          if 0x10000 ≤ v ∧ v ≤ 0x10FFFF then retChar v tail else none
        else none
      | _ => none
    else none

private theorem decodeOneUtf8Char_nonempty {bs : List Nat} {c : Char} {tail : List Nat}
    (h : decodeOneUtf8Char bs = some (c, tail)) : tail.length < bs.length := by
  rcases bs with _ | ⟨b0, rest⟩
  · simp [decodeOneUtf8Char] at h
  · dsimp only [decodeOneUtf8Char] at h
    split at h
    · rw [retChar_tail h]; simp
    · split at h
      · rcases rest with _ | ⟨b1, tail'⟩
        · simp at h
        · dsimp only at h
          split at h
          · rw [retChar_tail h]; simp only [List.length_cons]; omega
          · simp at h
      · split at h
        · rcases rest with _ | ⟨b1, _ | ⟨b2, tail'⟩⟩
          · simp at h
          · simp at h
          · dsimp only at h
            split at h
            · split at h
              · rw [retChar_tail h]; simp only [List.length_cons]; omega
              · simp at h
            · simp at h
        · split at h
          · rcases rest with _ | ⟨b1, _ | ⟨b2, _ | ⟨b3, tail'⟩⟩⟩
            · simp at h
            · simp at h
            · simp at h
            · dsimp only at h
              split at h
              · split at h
                · rw [retChar_tail h]; simp only [List.length_cons]; omega
                · simp at h
              · simp at h
          · simp at h

/-- Decoding a list of UTF-8 byte values (each 0..255) back to Unicode scalar values. -/
def decodeUtf8 : List Nat → Option (List Char)
  | [] => some []
  | b0 :: rest =>
    match h : decodeOneUtf8Char (b0 :: rest) with
    | some (c, tail) =>
      have : tail.length < (b0 :: rest).length := decodeOneUtf8Char_nonempty h
      (decodeUtf8 tail).map (c :: ·)
    | none => none
  termination_by xs => xs.length

private theorem scalarToChar_self (c : Char) : scalarToChar? c.val.toNat = some c := by
  unfold scalarToChar?
  have hvalid : Nat.isValidChar c.val.toNat := c.valid
  simp only [hvalid, ↓reduceDIte]
  cases c with
  | mk val valid => rfl

private theorem char_val_bound (c : Char) : c.val.toNat ≤ 0x10FFFF := by
  have h : Nat.isValidChar c.val.toNat := c.valid
  unfold Nat.isValidChar at h
  omega

private theorem arith_2byte (n : Nat) (h1 : ¬ n < 0x80) (h2 : n < 0x800) :
    0xC2 ≤ 0xC0 + n / 64 ∧ 0xC0 + n / 64 < 0xE0 ∧
    0x80 ≤ 0x80 + n % 64 ∧ 0x80 + n % 64 < 0xC0 ∧
    (0xC0 + n / 64 - 0xC0) * 64 + (0x80 + n % 64 - 0x80) = n := by omega

private theorem arith_3byte (n : Nat) (h2 : ¬ n < 0x800) (h3 : n < 0x10000) :
    0xE0 ≤ 0xE0 + n / 4096 ∧ 0xE0 + n / 4096 < 0xF0 ∧
    0x80 ≤ 0x80 + (n / 64) % 64 ∧ 0x80 + (n / 64) % 64 < 0xC0 ∧
    0x80 ≤ 0x80 + n % 64 ∧ 0x80 + n % 64 < 0xC0 ∧
    (0xE0 + n / 4096 - 0xE0) * 4096 + (0x80 + (n / 64) % 64 - 0x80) * 64 + (0x80 + n % 64 - 0x80) = n := by omega

private theorem arith_4byte (n : Nat) (h3 : ¬ n < 0x10000) (hb : n ≤ 0x10FFFF) :
    0xF0 ≤ 0xF0 + n / 262144 ∧ 0xF0 + n / 262144 < 0xF5 ∧
    0x80 ≤ 0x80 + (n / 4096) % 64 ∧ 0x80 + (n / 4096) % 64 < 0xC0 ∧
    0x80 ≤ 0x80 + (n / 64) % 64 ∧ 0x80 + (n / 64) % 64 < 0xC0 ∧
    0x80 ≤ 0x80 + n % 64 ∧ 0x80 + n % 64 < 0xC0 ∧
    (0xF0 + n / 262144 - 0xF0) * 262144 + (0x80 + (n / 4096) % 64 - 0x80) * 4096
      + (0x80 + (n / 64) % 64 - 0x80) * 64 + (0x80 + n % 64 - 0x80) = n := by
  have hm0 : n / 262144 < 5 := Nat.div_lt_of_lt_mul (by omega)
  have hm1 : (n / 4096) % 64 < 64 := Nat.mod_lt _ (by decide)
  have hm2 : (n / 64) % 64 < 64 := Nat.mod_lt _ (by decide)
  have hm3 : n % 64 < 64 := Nat.mod_lt _ (by decide)
  have hd1 : (n / 4096) / 64 = n / 262144 := by rw [Nat.div_div_eq_div_mul]
  have hd2 : (n / 64) / 64 = n / 4096 := by rw [Nat.div_div_eq_div_mul]
  have hr1 : (n / 4096) / 64 * 64 + (n / 4096) % 64 = n / 4096 := by
    rw [Nat.mul_comm]; exact Nat.div_add_mod (n / 4096) 64
  have hr2 : (n / 64) / 64 * 64 + (n / 64) % 64 = n / 64 := by
    rw [Nat.mul_comm]; exact Nat.div_add_mod (n / 64) 64
  have hr3 : (n / 64) * 64 + n % 64 = n := by
    rw [Nat.mul_comm]; exact Nat.div_add_mod n 64
  rw [hd1] at hr1
  rw [hd2] at hr2
  refine ⟨by omega, by omega, by omega, by omega, by omega, by omega, by omega, by omega, ?_⟩
  have ha : (0xF0 + n / 262144 - 0xF0) = n / 262144 := by omega
  have hb1 : (0x80 + (n / 4096) % 64 - 0x80) = (n / 4096) % 64 := by omega
  have hb2 : (0x80 + (n / 64) % 64 - 0x80) = (n / 64) % 64 := by omega
  have hb3 : (0x80 + n % 64 - 0x80) = n % 64 := by omega
  rw [ha, hb1, hb2, hb3]
  calc
    (n / 262144) * 262144 + ((n / 4096) % 64) * 4096 + ((n / 64) % 64) * 64 + n % 64
      = ((n / 262144 * 64 + (n / 4096) % 64) * 64 + (n / 64) % 64) * 64 + n % 64 := by
          simp only [Nat.add_mul, Nat.mul_assoc]
    _ = ((n / 4096) * 64 + (n / 64) % 64) * 64 + n % 64 := by rw [hr1]
    _ = (n / 64) * 64 + n % 64 := by rw [hr2]
    _ = n := hr3

private theorem decodeOneUtf8Char_4byte (c : Char) (n : Nat) (tail : List Nat)
    (h3 : ¬ n < 0x10000) (hb : n ≤ 0x10FFFF)
    (hsc : scalarToChar? n = some c) :
    decodeOneUtf8Char ((0xF0 + n / 262144) :: (0x80 + (n / 4096) % 64) ::
      (0x80 + (n / 64) % 64) :: (0x80 + n % 64) :: tail) = some (c, tail) := by
  obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9⟩ := arith_4byte n h3 hb
  have hn1 : ¬ (0xF0 + n / 262144 < 0x80) := by omega
  have hn2 : ¬ (0xC2 ≤ 0xF0 + n / 262144 ∧ 0xF0 + n / 262144 < 0xE0) := by omega
  have hn3 : ¬ (0xE0 ≤ 0xF0 + n / 262144 ∧ 0xF0 + n / 262144 < 0xF0) := by omega
  rw [decodeOneUtf8Char.eq_2, if_neg hn1, if_neg hn2, if_neg hn3, if_pos ⟨g1, g2⟩]
  dsimp only
  rw [if_pos ⟨g3, g4, g5, g6, g7, g8⟩]
  rw [g9, if_pos ⟨by omega, hb⟩]
  simp [retChar, hsc]

private theorem decodeOneUtf8Char_encodeUtf8Char (c : Char) (tail : List Nat) :
    decodeOneUtf8Char (encodeUtf8Char c ++ tail) = some (c, tail) := by
  have hbound : c.val.toNat ≤ 0x10FFFF := char_val_bound c
  have hsc := scalarToChar_self c
  generalize hn : c.val.toNat = n at hbound hsc
  unfold encodeUtf8Char
  rw [hn]
  by_cases h1 : n < 0x80
  · rw [if_pos h1, List.singleton_append]
    simp [decodeOneUtf8Char, h1, retChar, hsc]
  · rw [if_neg h1]
    by_cases h2 : n < 0x800
    · rw [if_pos h2, List.cons_append, List.singleton_append]
      obtain ⟨g1, g2, g3, g4, g5⟩ := arith_2byte n h1 h2
      have hn1 : ¬ (0xC0 + n / 64 < 0x80) := by omega
      rw [decodeOneUtf8Char.eq_2, if_neg hn1, if_pos ⟨g1, g2⟩]
      rw [if_pos ⟨g3, g4⟩, g5]
      simp [retChar, hsc]
    · rw [if_neg h2]
      by_cases h3 : n < 0x10000
      · rw [if_pos h3, List.cons_append, List.cons_append, List.singleton_append]
        obtain ⟨g1, g2, g3, g4, g5, g6, g7⟩ := arith_3byte n h2 h3
        have hn1 : ¬ (0xE0 + n / 4096 < 0x80) := by omega
        have hn2 : ¬ (0xC2 ≤ 0xE0 + n / 4096 ∧ 0xE0 + n / 4096 < 0xE0) := by omega
        rw [decodeOneUtf8Char.eq_2, if_neg hn1, if_neg hn2, if_pos ⟨g1, g2⟩]
        dsimp only
        rw [if_pos ⟨g3, g4, g5, g6⟩]
        rw [g7, if_pos (by omega)]
        simp [retChar, hsc]
      · rw [if_neg h3, List.cons_append, List.cons_append, List.cons_append, List.singleton_append]
        exact decodeOneUtf8Char_4byte c n tail h3 hbound hsc

theorem decodeUtf8_encodeUtf8 (s : List Char) : decodeUtf8 (encodeUtf8 s) = some s := by
  induction s with
  | nil => simp [encodeUtf8, decodeUtf8]
  | cons c cs ih =>
    have hnonempty : ∃ b rest, encodeUtf8Char c ++ encodeUtf8 cs = b :: rest := by
      unfold encodeUtf8Char
      repeat' split
      all_goals exact ⟨_, _, rfl⟩
    rcases hnonempty with ⟨b, rest, hcons⟩
    change decodeUtf8 (encodeUtf8Char c ++ encodeUtf8 cs) = some (c :: cs)
    rw [hcons, decodeUtf8.eq_2]
    have hdec := decodeOneUtf8Char_encodeUtf8Char c (encodeUtf8 cs)
    rw [hcons] at hdec
    split <;> simp_all

/-- Atomic persistence disk state: live store bytes × optional temp file bytes. -/
structure DiskState where
  live : Option (List Nat)
  tmp  : Option (List Nat)
  deriving DecidableEq

inductive PersistStep
  | openTmpExcl
  | writeBytes (bytes : List Nat)
  | truncateBytes (n : Nat)
  | fsyncTmp
  | renameTmpToLive
  | cleanupTmpOnError

def stepDisk (d : DiskState) : PersistStep → DiskState
  | .openTmpExcl       => { d with tmp := some [] }
  | .writeBytes bs     => { d with tmp := some bs }
  | .truncateBytes n   => { d with tmp := d.tmp.map (fun bs => bs.take n) }
  | .fsyncTmp          => d
  | .renameTmpToLive   => { live := d.tmp, tmp := none }
  | .cleanupTmpOnError => { d with tmp := none }

def runDisk (d : DiskState) (steps : List PersistStep) : DiskState :=
  steps.foldl stepDisk d

def fixedPersistSteps (doc : List Char) : List PersistStep :=
  let bytes := encodeUtf8 doc
  [.openTmpExcl, .writeBytes bytes, .truncateBytes bytes.length, .fsyncTmp, .renameTmpToLive]

/-- Any prefix before `renameTmpToLive` leaves `live` untouched on crash/error. -/
theorem pre_rename_preserves_live (d : DiskState) (steps : List PersistStep)
    (h : ∀ st ∈ steps, st ≠ .renameTmpToLive) :
    (runDisk d steps).live = d.live := by
  induction steps generalizing d with
  | nil => rfl
  | cons st rest ih =>
    simp only [runDisk, List.foldl_cons]
    have hne : st ≠ .renameTmpToLive := h st (by simp)
    have hrest : ∀ s ∈ rest, s ≠ .renameTmpToLive := fun s hs => h s (by simp [hs])
    have hstep : (stepDisk d st).live = d.live := by
      cases st <;> simp [stepDisk] at hne ⊢
    change (runDisk (stepDisk d st) rest).live = d.live
    rw [ih (stepDisk d st) hrest, hstep]

/-- Fixed persist sequence writes exact UTF-8 bytes and decodes cleanly on reopen. -/
theorem fixed_persist_reopen_roundtrip (d : DiskState) (doc : List Char) :
    (runDisk d (fixedPersistSteps doc)).live = some (encodeUtf8 doc) ∧
    ((runDisk d (fixedPersistSteps doc)).live.bind decodeUtf8) = some doc := by
  have hlive : (runDisk d (fixedPersistSteps doc)).live = some (encodeUtf8 doc) := by
    simp [runDisk, fixedPersistSteps, stepDisk]
  refine ⟨hlive, ?_⟩
  rw [hlive]
  exact decodeUtf8_encodeUtf8 doc

/-- Concrete witnesses matching real counterexamples: ASCII, Chinese CJK, and emoji. -/
theorem witness_chinese_truncation_corrupts :
    let s := "例行通知".toList
    utf16UnitLen s = 4 ∧ utf8ByteLen s = 12 ∧
    (encodeUtf8 s).take (utf16UnitLen s) ≠ encodeUtf8 s := by
  refine ⟨by decide, by decide, ?_⟩
  apply buggy_truncate_loses_suffix
  exact ⟨'例', by decide, by decide⟩

theorem witness_emoji_truncation_corrupts :
    let s := "🚀通知".toList
    utf16UnitLen s = 4 ∧ utf8ByteLen s = 10 ∧
    (encodeUtf8 s).take (utf16UnitLen s) ≠ encodeUtf8 s := by
  refine ⟨by decide, by decide, ?_⟩
  apply buggy_truncate_loses_suffix
  exact ⟨'🚀', by decide, by decide⟩

#print axioms utf16_le_utf8
#print axioms non_ascii_strict_lt
#print axioms buggy_truncate_loses_suffix
#print axioms decodeUtf8_encodeUtf8
#print axioms pre_rename_preserves_live
#print axioms fixed_persist_reopen_roundtrip

end NotificationIngress.StorageEncoding
