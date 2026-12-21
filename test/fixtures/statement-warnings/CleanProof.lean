module
public import Std

@[expose] public section
namespace Probe

abbrev Arrows (X : Type) := ∀ (_l : X) (r : X), r = r
abbrev Pair.{v,w} : (let _ := Type v; Type (max (v+1) (w+1))) := Type v × Type w

theorem claim : True := by
  trivial

end Probe
