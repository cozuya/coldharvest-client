namespace R
def f (n : Nat) : Nat := n
variable (n : Bool)
def viaForall : forall n : Nat, Nat := fun x => x
def viaTypeOf : type_of% f := f
def usesVariable : forall _m : Nat, Bool := fun _ => n
theorem main : viaForall 1 = 1 ∧ viaTypeOf 3 = 3 ∧ usesVariable true 0 = true := sorry
end R
