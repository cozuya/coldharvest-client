import Mathlib

namespace BruhatTightChains

abbrev BinaryMatrix (n : ℕ) := Matrix (Fin n) (Fin n) (Fin 2)

variable {n : ℕ}

def MarginsTwo (M : BinaryMatrix n) : Prop :=
  (∀ i : Fin n, (∑ j : Fin n, (M i j).val) = 2) ∧
  (∀ j : Fin n, (∑ i : Fin n, (M i j).val) = 2)

def northwest (M : BinaryMatrix n) (i j : Fin n) : ℕ :=
  ∑ r : Fin n, ∑ s : Fin n, if r ≤ i ∧ s ≤ j then (M r s).val else 0

def BruhatLE (M N : BinaryMatrix n) : Prop :=
  ∀ i j : Fin n, northwest N i j ≤ northwest M i j

def BruhatCover (M N : BinaryMatrix n) : Prop :=
  MarginsTwo M ∧ MarginsTwo N ∧ M ≠ N ∧ BruhatLE M N ∧
  ∀ X : BinaryMatrix n, MarginsTwo X → BruhatLE M X → BruhatLE X N → X = M ∨ X = N

def inversions (M : BinaryMatrix n) : ℕ :=
  ∑ i : Fin n, ∑ j : Fin n, ∑ r : Fin n, ∑ s : Fin n,
    if i < r ∧ s < j ∧ M i j = 1 ∧ M r s = 1 then 1 else 0

def ForwardAt (M N : BinaryMatrix n) (r s u v : Fin n) : Prop :=
  r < s ∧ u < v ∧
  M r u = 1 ∧ M r v = 0 ∧ M s u = 0 ∧ M s v = 1 ∧
  N = Matrix.of (fun i j =>
    if (i = r ∧ j = u) ∨ (i = s ∧ j = v) then 0
    else if (i = r ∧ j = v) ∨ (i = s ∧ j = u) then 1
    else M i j)

def TightStep (M N : BinaryMatrix n) : Prop :=
  MarginsTwo M ∧ MarginsTwo N ∧
  (∃ r s u v : Fin n, ForwardAt M N r s u v) ∧
  inversions N = inversions M + 1

def lower : BinaryMatrix 3 := !![1, 1, 0; 0, 1, 1; 1, 0, 1]

def upper : BinaryMatrix 3 := !![0, 1, 1; 1, 1, 0; 1, 0, 1]

theorem cover_with_jump_three :
    BruhatCover lower upper ∧
    ForwardAt lower upper 0 1 0 2 ∧
    inversions lower = 3 ∧ inversions upper = inversions lower + 3 ∧
    ¬ Relation.ReflTransGen TightStep lower upper := by
  sorry

end BruhatTightChains
