import Mathlib

namespace SquareInterval

noncomputable section

section Covariance

variable {U V : Type*} [Group U] [Group V] (R : U → V → Prop)

def equivariant : Subgroup (U → V) where
  carrier := {f | ∀ (b : U) (g : V), R b g →
    ∀ x : U, f (b * x) = MulAut.conj g (f x)}
  one_mem' := by
    intro b g _ x
    exact (map_one (MulAut.conj g)).symm
  mul_mem' := by
    intro f h hf hh b g hbg x
    change f (b * x) * h (b * x) = MulAut.conj g (f x * h x)
    rw [hf b g hbg x, hh b g hbg x, map_mul]
  inv_mem' := by
    intro f hf b g hbg x
    change (f (b * x))⁻¹ = MulAut.conj g ((f x)⁻¹)
    rw [hf b g hbg x, map_inv]

def shift (d : U) (f : equivariant R) : equivariant R :=
  ⟨fun x => f.1 (x * d), by
    intro b g hbg x
    change f.1 (b * x * d) = MulAut.conj g (f.1 (x * d))
    rw [mul_assoc]
    exact f.2 b g hbg (x * d)⟩

def action : U →* MulAut (equivariant R) where
  toFun d :=
    { toFun := shift R d
      invFun := shift R d⁻¹
      left_inv := by
        intro f
        apply Subtype.ext
        funext x
        change f.1 (x * d⁻¹ * d) = f.1 x
        rw [mul_assoc, inv_mul_cancel, mul_one]
      right_inv := by
        intro f
        apply Subtype.ext
        funext x
        change f.1 (x * d * d⁻¹) = f.1 x
        rw [mul_assoc, mul_inv_cancel, mul_one]
      map_mul' := fun _ _ => rfl }
  map_one' := by
    apply MulEquiv.ext
    intro f
    apply Subtype.ext
    funext x
    change f.1 (x * 1) = f.1 x
    rw [mul_one]
  map_mul' := by
    intro d e
    apply MulEquiv.ext
    intro f
    apply Subtype.ext
    funext x
    change f.1 (x * (d * e)) = f.1 (x * d * e)
    rw [mul_assoc]

end Covariance

abbrev k := GaloisField 2 3
abbrev I₄ := Fin 2 ⊕ Fin 2
abbrev T := Matrix.SpecialLinearGroup (Fin 2) k
abbrev D := Matrix.SpecialLinearGroup I₄ k

-- The pairs (b,g) with b in D₀ and φ(b) given by conjugation by g.
def blockPair (b : D) (g : T) : Prop :=
  let A : Matrix (Fin 2) (Fin 2) k := g
  ∃ a : kˣ, (b : Matrix I₄ I₄ k) =
    Matrix.fromBlocks ((a : k) • A) 0 0
      (((a⁻¹ : kˣ) : k) • A.map (fun z => z ^ 2))

abbrev N := equivariant blockPair
abbrev G := SemidirectProduct N D (action blockPair)
def H : Subgroup G := (SemidirectProduct.inr : D →* G).range

-- Faces ordered by inclusion of vertex sets. Each edge fixes one coordinate.
abbrev SquareFace := {s : Set (Bool × Bool) //
  s = ∅ ∨ (∃ p, s = {p}) ∨ (∃ i : Bool, s = {p | p.1 = i}) ∨
    (∃ j : Bool, s = {p | p.2 = j}) ∨ s = Set.univ}

def EulerianRankThree (P : Type*) [PartialOrder P] : Prop :=
  Finite P ∧ ∃ r : P → ℕ,
    (∃ x : P, IsBot x ∧ r x = 0) ∧
    (∃ x : P, IsTop x ∧ r x = 3) ∧
    (∀ x y : P, x ⋖ y → r y = r x + 1) ∧
    ∀ x y : P, x < y →
      Nat.card {z : P // x ≤ z ∧ z ≤ y ∧ Even (r z)} =
      Nat.card {z : P // x ≤ z ∧ z ≤ y ∧ Odd (r z)}

abbrev Overgroups {A : Type*} [Group A] (J : Subgroup A) :=
  ↥(Set.Icc J (⊤ : Subgroup A))

-- The last conjunct witnesses failure of distributivity, hence non-Booleanity.
def IsNonBooleanEulerianSquare {A : Type*} [Group A] (J : Subgroup A) : Prop :=
  Nonempty (Overgroups J ≃o SquareFace) ∧
  EulerianRankThree (Overgroups J) ∧
  ∃ X Y Z : Overgroups J, X ⊓ (Y ⊔ Z) ≠ (X ⊓ Y) ⊔ (X ⊓ Z)

/-
Proof note: the primitive case can be handled without a classification
hypothesis. Use X for the extension domain, K for the kernel, B for the
block diagonal group and C ≤ K for the order-seven block scalars. By
homogeneity X has no nontrivial abelian normal subgroup.

For p = 5, 13, 73 the p-part of |D| is p. An element of order p has
four distinct eigenvalues over the algebraic closure (the orders of
8 modulo p are 4, 4, 3). Its cyclic group has solvable normalizer,
since its centralizer is abelian. If p divided |K|, the normalizer in
X of a Sylow p-subgroup of K would map onto X/K by Sylow conjugacy,
impossible. Since 504 divides |X/K|, the odd part of |K| divides 441.

Every L ≤ K normal in X acts faithfully on its Sylow 2-subgroups.
Indeed the kernel is normal in X and has a unique Sylow 2-subgroup
by intersecting with any Sylow 2-subgroup of L. Its center would be
abelian normal in X, so this Sylow subgroup is trivial. The kernel
now has order dividing 441, hence a unique Sylow 7-subgroup, likewise
trivial, leaving a 3-group, likewise trivial.

If B ≤ X, then K contains C times one T factor with index a power of
two. This product acts transitively on the Sylow 2-subgroups of K:
multiply it by a Sylow 2-subgroup of K containing one of its own to
get all of K. The other simple T factor acts trivially since it commutes
with this transitive action on at most 441 points and has order 504.
Thus it centralizes K by faithfulness, forcing K to equal the indicated
product, so Z(K) = C, impossible.

Otherwise K ∩ B = C and the no-swap argument gives N_K(C) = C.
The Sylow 7-subgroups of D are abelian, so C is Sylow in K. Transfer
from K to C fixes a generator of C: only the right coset C is fixed
and the seven-cycles contribute identity. The kernel L is characteristic
in K as the set of elements of order prime to seven. On the at most
nine Sylow 2-subgroups of L, C and the graph copy of T cannot both
act nontrivially: a seven-cycle has centralizer of order at most 14.
Thus one of the two centralizes L by faithfulness. In either case
L ≤ C since the graph copy has centralizer C in D and K ∩ B = C.
This forces K = C, again impossible.
-/

theorem square_interval : Finite G ∧ IsNonBooleanEulerianSquare H := by
  sorry

end

end SquareInterval
