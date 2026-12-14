module

public import CH127.Definitions
public import CH127.CyclicRows
public import CH127.Northwest
public import CH127.Interval
public import CH127.InversionCount
public import CH127.CyclicBruhatCover

public section

open scoped BigOperators

namespace Verification

/-- Restatement on ordinary `Fin n`-indexed matrices. The interval is
tested against all binary matrices with the prescribed line sums. -/
theorem cyclic_non_tight_cover (n : ℕ) (hn : 4 ≤ n) :
    let S := Matrix (Fin n) (Fin n) ℕ
    let A : S := fun i j => if j = i ∨ j.val = (i.val + 1) % n then 1 else 0
    let C : S := fun i j => A (Equiv.swap
      (⟨0, Nat.lt_of_lt_of_le (Nat.zero_lt_succ 3) hn⟩ : Fin n)
      ⟨1, Nat.lt_of_lt_of_le (Nat.succ_lt_succ (Nat.zero_lt_succ 2)) hn⟩ i) j
    let admissible (M : S) :=
      (∀ i j, M i j = 0 ∨ M i j = 1) ∧
      (∀ i, (∑ j : Fin n, M i j) = 2) ∧ (∀ j, (∑ i : Fin n, M i j) = 2)
    let nw (M : S) (r s : Fin n) :=
      ∑ i : Fin n, ∑ j : Fin n, if i ≤ r ∧ j ≤ s then M i j else 0
    let below (X Y : S) := ∀ r s, nw Y r s ≤ nw X r s
    let inv (M : S) : ℕ := ∑ i : Fin n, ∑ r : Fin n, ∑ j : Fin n, ∑ s : Fin n,
      if i < r ∧ s < j ∧ M i j = 1 ∧ M r s = 1 then 1 else 0
    let move (X Y : S) := admissible X ∧ admissible Y ∧
      ∃ i r j s : Fin n, i < r ∧ j < s ∧
        X i j = 1 ∧ X i s = 0 ∧ X r j = 0 ∧ X r s = 1 ∧
        Y i j = 0 ∧ Y i s = 1 ∧ Y r j = 1 ∧ Y r s = 0 ∧
        ∀ u v, ((u ≠ i ∧ u ≠ r) ∨ (v ≠ j ∧ v ≠ s)) → Y u v = X u v
    (admissible A ∧ admissible C ∧ below A C ∧ A ≠ C ∧
        ∀ B : S, admissible B → below A B → below B C → B = A ∨ B = C) ∧
      inv A = 2 * n - 3 ∧ inv C = 2 * n ∧
      ¬ ∃ (k : ℕ) (f : ℕ → S), f 0 = A ∧ f k = C ∧ (∀ t, t ≤ k → admissible (f t)) ∧
        (∀ t, t < k → f t ≠ f (t + 1) ∧ Relation.ReflTransGen move (f t) (f (t + 1))) ∧
        inv C = inv A + k :=
  CH127.cyclic_non_tight_cover n hn

/-- The first allowed size jointly realizes both leading binders. -/
theorem cyclic_non_tight_cover_joint_witness : ∃ n : ℕ, ∃ _hn : 4 ≤ n, True :=
  ⟨4, Nat.le_refl 4, trivial⟩

end Verification
