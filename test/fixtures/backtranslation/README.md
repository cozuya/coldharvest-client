# Back-translation fixtures

Each `*.table.json` is the expr-table-v1 type representation that `src/launch/verification-audit.lean`
(`typeRepresentation info false true`) produced for the theorem of the `.lean` beside it, on Lean v4.35.0 with the
pinned Mathlib (`scopes.lean` uses core Lean only), on 2026-12-13.

- `ch220218.lean`, `ch86748.lean`: the exact statements of the owner's hosted verifies of CH-220218 and CH-86748
  (public research), which `variable {n : ℕ}` made unsendable before the variables were read from the compiler.
- `ch19492.lean`: the exact statement of the owner's verify of CH-19492 (2026-12-14), whose definitions sit under
  `variable {U V : Type*} [Group U] [Group V] (R : U → V → Prop)` inside `noncomputable section`: two unnamed
  instance variables, which still send nothing until they can be told apart safely (#156).
- `instances.lean` (core Lean): two unnamed instance variables a definition uses both, one or neither of, and one
  written twice.
- `scopes.lean`: a section-variable hypothesis that only a tactic uses, a shadowing binder, and instance variables
  that a definition uses or does not.
- `written-types.lean` (core Lean): result types whose leading binder is named like a section variable it does not
  include, written with ASCII `forall` or produced by `type_of%`, beside one that does include it. (A `def` whose type
  is `_` does not compile on v4.35.0, so that shape has only a synthetic table.)

To regenerate one, compile the statement followed by the audit's definitions (without its `main`) and an `#eval`
that writes `ColdHarvestAudit.typeRepresentation` of the theorem.
