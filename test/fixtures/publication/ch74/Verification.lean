module

public import Mathlib
public import Kourovka.Words
public import Kourovka.Gadget
public import Kourovka.Encoding
public import Kourovka.Forward
public import Kourovka.Backward
public import ColdHarvestStatement1
public import Kourovka.Problem10_2

/-!
# Verification of Kourovka 10.2

This file restates `Kourovka102.exists_closed_nonvariety_iff_exists_graph_sequence` using only
notions from Mathlib, with the project definitions `Kourovka102.IsClosedClass` and
`Kourovka102.IsMixedVariety` replaced by their definitions, and records the joint-witness
statement for the leading binders of the main theorem.
-/

namespace Kourovka102

universe u

/-- The main theorem with the project definitions replaced by their definitions.

Let `A` be an almost full functor from graphs (types with a binary relation) to abelian
groups.  Then there is a class `K` of groups which is closed under homomorphic images,
Cartesian products and those subgroups of Cartesian powers that contain the diagonal, and
which is not a mixed variety (not definable by any set of constants and any set of mixed
words), if and only if there are graphs indexed by the ordinals with a homomorphism from each
later graph to each earlier one and none from an earlier graph to a later one. -/
public theorem exists_closed_nonvariety_iff_exists_graph_sequence_mathlib
    (A : (V : Type u) → (V → V → Prop) → Type u)
    [∀ (V : Type u) (r : V → V → Prop), AddCommGroup (A V r)]
    (Amap : ∀ {V W : Type u} (r : V → V → Prop) (s : W → W → Prop),
      (r →r s) → (A V r →+ A W s))
    (Amap_id : ∀ {V : Type u} (r : V → V → Prop),
      Amap r r (RelHom.id r) = AddMonoidHom.id (A V r))
    (Amap_comp : ∀ {V W Z : Type u} (r : V → V → Prop) (s : W → W → Prop)
      (t : Z → Z → Prop) (g : s →r t) (f : r →r s),
      Amap r t (RelHom.comp g f) = AddMonoidHom.comp (Amap s t g) (Amap r s f))
    (almost_full : ∀ {V W : Type u} (r : V → V → Prop) (s : W → W → Prop),
      Function.Bijective (FreeAbelianGroup.lift (Amap r s))) :
    (∃ K : ((G : Type u) → [Group G] → Prop),
      ((∀ (G H : Type u) [Group G] [Group H] (p : G →* H),
          Function.Surjective p → K G → K H) ∧
        (∀ (I : Type u) (G : I → Type u) [∀ i, Group (G i)],
          (∀ i, K (G i)) → K ((i : I) → G i)) ∧
        (∀ (I : Type u) (G : Type u) [Group G] (S : Subgroup (I → G)),
          (∀ g : G, (fun _ : I => g) ∈ S) → K G → K ↥S)) ∧
      ¬ ∃ (C : Type u) (W : Set (FreeGroup (C ⊕ ℕ))),
        ∀ (G : Type u) [Group G],
          K G ↔ ∃ c : C → G, ∀ w : FreeGroup (C ⊕ ℕ), w ∈ W →
            ∀ x : ℕ → G, FreeGroup.lift (Sum.elim c x) w = 1) ↔
      ∃ (V : Ordinal.{u} → Type u) (r : (α : Ordinal.{u}) → V α → V α → Prop),
        ∀ α β : Ordinal.{u}, α < β →
          Nonempty (r β →r r α) ∧ IsEmpty (r α →r r β) :=
  (exists_congr fun K =>
    and_congr (isClosedClass_iff K).symm (not_congr (isMixedVariety_iff K).symm)).trans
    (exists_closed_nonvariety_iff_exists_graph_sequence A Amap Amap_id Amap_comp almost_full)

/-- Joint witness for the leading binders of
`Kourovka102.exists_closed_nonvariety_iff_exists_graph_sequence`.  All six leading binders
(the functor `A`, its abelian group structures, its action on homomorphisms, the two functor
laws and almost fullness) belong to the single cited hypothesis, Przeździecki's Theorem 3.14,
which is therefore the only premise. -/
public theorem joint_witness :
    (∃ (A : (V : Type u) → (V → V → Prop) → Type u)
        (_ : ∀ (V : Type u) (r : V → V → Prop), AddCommGroup (A V r))
        (Amap : ∀ {V W : Type u} (r : V → V → Prop) (s : W → W → Prop),
          (r →r s) → (A V r →+ A W s))
        (_ : ∀ {V : Type u} (r : V → V → Prop),
          Amap r r (RelHom.id r) = AddMonoidHom.id (A V r))
        (_ : ∀ {V W Z : Type u} (r : V → V → Prop) (s : W → W → Prop)
          (t : Z → Z → Prop) (g : s →r t) (f : r →r s),
          Amap r t (RelHom.comp g f) = AddMonoidHom.comp (Amap s t g) (Amap r s f))
        (_ : ∀ {V W : Type u} (r : V → V → Prop) (s : W → W → Prop),
          Function.Bijective (FreeAbelianGroup.lift (Amap r s))), True) →
    ∃ (A : (V : Type u) → (V → V → Prop) → Type u)
        (_ : ∀ (V : Type u) (r : V → V → Prop), AddCommGroup (A V r))
        (Amap : ∀ {V W : Type u} (r : V → V → Prop) (s : W → W → Prop),
          (r →r s) → (A V r →+ A W s))
        (_ : ∀ {V : Type u} (r : V → V → Prop),
          Amap r r (RelHom.id r) = AddMonoidHom.id (A V r))
        (_ : ∀ {V W Z : Type u} (r : V → V → Prop) (s : W → W → Prop)
          (t : Z → Z → Prop) (g : s →r t) (f : r →r s),
          Amap r t (RelHom.comp g f) = AddMonoidHom.comp (Amap s t g) (Amap r s f))
        (_ : ∀ {V W : Type u} (r : V → V → Prop) (s : W → W → Prop),
          Function.Bijective (FreeAbelianGroup.lift (Amap r s))), True :=
  fun h => h

end Kourovka102
