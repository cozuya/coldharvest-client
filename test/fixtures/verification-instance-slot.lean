namespace ColdHarvestSlotFixture
class Chain (n : Nat) where
  unit : Unit
instance : Chain 0 := ⟨()⟩
instance [Chain n] : Chain (Nat.succ n) := ⟨()⟩
set_option warn.classDefReducibility false in
def explicitChain : Chain 200 := ⟨()⟩
def needsChain (n : Nat) [Chain n] : Bool := true
theorem probe : @needsChain 200 explicitChain = true ∧ (1 : Nat) = 1 := by decide
open Lean Meta in
run_meta do
  let info ← getConstInfo `ColdHarvestSlotFixture.probe
  let type := mkApp (mkConst `ColdHarvestSlotFixture.Chain) (mkNatLit 200)
  let timedOut ← withOptions (·.set `synthInstance.maxHeartbeats (1 : Nat) |>.set `synthInstance.maxSize (1000 : Nat)) <|
    tryCatchRuntimeEx (do
      let _ ← trySynthInstance type
      pure false) fun ex => do
      logInfo ex.toMessageData
      pure true
  unless timedOut do throwError "expected synthesis timeout"
  let (_, positions) ← withOptions (·.set `synthInstance.maxHeartbeats (1 : Nat) |>.set `synthInstance.maxSize (1000 : Nat)) <|
    (ColdHarvestAudit.instancePositions info.type SubExpr.Pos.root).run {}
  unless positions.checked > positions.canonical && positions.canonical > 0 do
    throwError "unexpected positions {positions.checked} / {positions.canonical}"
  let .ok text ← ColdHarvestAudit.approvalType info positions.options
    | throwError "could not print the test type"
  unless text.contains "explicitChain" do throwError "the uncertified argument disappeared"
  let holes ← ColdHarvestAudit.verifiedHoles info text positions.canonical
  unless holes.isSome do throwError "the displayed type did not reconstruct"
end ColdHarvestSlotFixture
