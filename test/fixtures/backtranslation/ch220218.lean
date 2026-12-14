import Mathlib

namespace CH220218

abbrev Mat (n : ℕ) := Matrix (Fin n) (Fin n) ℕ

variable {n : ℕ}

/-- Membership in A(n,2). -/
def InA2 (M : Mat n) : Prop :=
  (∀ i j, M i j = 0 ∨ M i j = 1) ∧
  (∀ i, (∑ j, M i j) = 2) ∧
  (∀ j, (∑ i, M i j) = 2)

def northwest (M : Mat n) (i j : Fin n) : ℕ :=
  ∑ r ∈ Finset.Iic i, ∑ s ∈ Finset.Iic j, M r s

def BruhatLE (M N : Mat n) : Prop :=
  ∀ i j, northwest N i j ≤ northwest M i j

/-- For endpoints in A(n,2), test the cover against all of A(n,2). -/
def BruhatCover (M N : Mat n) : Prop :=
  M ≠ N ∧ BruhatLE M N ∧
  ∀ X : Mat n, InA2 X → BruhatLE M X → BruhatLE X N → X = M ∨ X = N

/-- Count each inverted pair of ones once, with the upper entry first. -/
def inversions (M : Mat n) : ℕ :=
  ∑ i, ∑ r ∈ Finset.Ioi i, ∑ j, ∑ s ∈ Finset.Iio j, M i j * M r s

/-- An upward switch from the identity to the reverse identity on two
rows and two columns, not necessarily consecutive. -/
def Interchange (M N : Mat n) : Prop :=
  ∃ i r j s : Fin n, i < r ∧ j < s ∧
    M i j = 1 ∧ M i s = 0 ∧ M r j = 0 ∧ M r s = 1 ∧
    N i j = 0 ∧ N i s = 1 ∧ N r j = 1 ∧ N r s = 0 ∧
    ∀ a b, ((a ≠ i ∧ a ≠ r) ∨ (b ≠ j ∧ b ≠ s)) → N a b = M a b

def SecondaryLE (M N : Mat n) : Prop :=
  Relation.ReflTransGen
    (fun X Y : Mat n => InA2 X ∧ InA2 Y ∧ Interchange X Y) M N

/-- A finite chain in secondary Bruhat order gaining one inversion per link. -/
def HasTightChain (M N : Mat n) : Prop :=
  Relation.ReflTransGen
    (fun X Y : Mat n => SecondaryLE X Y ∧ inversions Y = inversions X + 1) M N

/-- With zero-based indices, row i contains i and its cyclic successor. -/
def cycleMatrix (n : ℕ) : Mat n :=
  Matrix.of fun (i j : Fin n) =>
    if i = j ∨ i.val + 1 = j.val ∨ (i.val + 1 = n ∧ j.val = 0) then 1 else 0

def swapFirstTwoRows (M : Mat n) (hn : 4 ≤ n) : Mat n :=
  M.submatrix (Equiv.swap (⟨0, by omega⟩ : Fin n) (⟨1, by omega⟩ : Fin n)) id

theorem nonTightBruhatCover (n : ℕ) (hn : 4 ≤ n) :
    let A := cycleMatrix n
    let C := swapFirstTwoRows A hn
    InA2 A ∧ InA2 C ∧ BruhatCover A C ∧
    inversions A = 2 * n - 3 ∧ inversions C = 2 * n ∧
    ¬ HasTightChain A C := by
  sorry

end CH220218
