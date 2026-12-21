module
public import Std

@[expose] public section
namespace Probe

abbrev Arrows (X : Type) := ∀ (l : X) (r : X), r = r
abbrev Pair.{v,w} := Type v × Type w

theorem claim : True := by
  trivial

end Probe
