namespace T
variable {n : Nat} (hn : 4 ≤ n)
def tacticUse (m : Nat) : Fin n := ⟨0, by omega⟩
def plain (m : Fin n) : Nat := m.val
def shadow (n : Nat) : Nat := n
class Witness (α : Type) where value : α
instance : Witness Nat := ⟨7⟩
section
variable {α : Type} [Witness α] [Inhabited α]
def picked : α := Witness.value
def listed (xs : List α) : List α := xs
end
theorem main : (tacticUse (n := 5) (by decide) 0).val = 0 ∧ plain (n := 1) 0 = 0 ∧ shadow 3 = 3 ∧
    (picked : Nat) = 7 ∧ listed [1] = [1] := sorry
end T
