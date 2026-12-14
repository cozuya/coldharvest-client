namespace I
class W (α : Type) where
  v : α
instance : W Nat := ⟨1⟩
instance : W Bool := ⟨true⟩
section Pair
variable {U V : Type} [W U] [W V] (R : U → V → Prop)
def both : U × V := (W.v, W.v)
def second : V := W.v
def related (u : U) (v : V) : Prop := R u v
end Pair
section Twice
variable {U : Type} [W U] [W U]
def twice : U := W.v
end Twice
theorem main : (both : Nat × Bool) = (1, true) ∧ (second : Bool) = true ∧
    related (fun (_ : Nat) (_ : Bool) => True) 1 true ∧ (twice : Nat) = 1 := sorry
end I
