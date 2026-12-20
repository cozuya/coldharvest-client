import Lean

open Lean Meta

namespace ColdHarvestAudit

structure NativeSite where
  name : String
  modul : String
  line : Nat
  column : Nat
  endLine : Nat
  endColumn : Nat
  deriving ToJson

structure InstanceElision where
  checked : Nat
  elided : Nat
  imports : Array String
  deriving ToJson

structure DraftRestatement where
  main : Option String
  witness : Option String
  deriving ToJson

/-- #179 (CH-55329): a predicate of the pinned library the frozen type uses, as its declaration's source lines. -/
structure LibraryDefinition where
  name : String
  source : String
  deriving ToJson

structure Observation where
  declaration : String
  elaboratedType : String
  typeRepresentation : Option String
  axioms : Array String
  role : String
  instanceElision : Option InstanceElision := none
  draftRestatement : Option DraftRestatement := none
  /-- Why Lean stopped the generated restatement check (a runtime limit, such as the recursion depth). -/
  draftRestatementStop : Option String := none
  libraryDefinitions : Array LibraryDefinition := #[]

instance : ToJson Observation where
  toJson obs := Json.mkObj ([
    ("declaration", toJson obs.declaration), ("elaboratedType", toJson obs.elaboratedType),
    ("typeRepresentation", toJson obs.typeRepresentation), ("axioms", toJson obs.axioms),
    ("role", toJson obs.role)
  ] ++ obs.instanceElision.toList.map (fun check => ("instanceElision", toJson check))
    ++ obs.draftRestatement.toList.map (fun check => ("draftRestatement", toJson check))
    ++ obs.draftRestatementStop.toList.map (fun stop => ("draftRestatementStop", toJson stop))
    ++ (if obs.libraryDefinitions.isEmpty then [] else
      [("libraryDefinitions", toJson obs.libraryDefinitions)]))

structure RejectedWitness where
  declaration : String
  projectConstants : Array String
  deriving ToJson

structure Audit where
  restatementSignature : Option String := none
  separateRestatementSignature : Bool := false
  rejectedWitness : Option RejectedWitness := none
  exportRoots : Array String := #[]
  declarations : Array Observation
  nativeSites : Array NativeSite
  modules : Array String
  hasRestatement : Bool
  witnessRequired : Bool
  witnessed : Bool
  deriving ToJson

def moduleName (env : Environment) (name : Name) : Option Name := do
  let idx ← env.getModuleIdxFor? name
  env.header.moduleNames[idx.toNat]?

def trustedModule (modul : Name) : Bool :=
  #[`Init, `Lean, `Std, `Mathlib, `Batteries, `Aesop, `Qq, `Plausible, `ProofWidgets,
    `ImportGraph, `LeanSearchClient].any (·.isPrefixOf modul)

def trustedConstant (env : Environment) (name : Name) : Bool :=
  (moduleName env name).any trustedModule

def theoremInfo (info : ConstantInfo) : Bool :=
  match info with
  | .thmInfo _ => true
  | _ => false

partial def typeDefinitions (env : Environment) (pending : List Name)
    (seen : NameSet) (definitions : Array (Name × List Name × Expr × Option Expr)) :
    MetaM (Array (Name × List Name × Expr × Option Expr)) := do
  let name :: tail := pending | return definitions
  if seen.contains name || trustedConstant env name then
    return ← typeDefinitions env tail seen definitions
  if definitions.size >= 1024 then throwError "Too many project definitions in the theorem type"
  let some info := env.find? name | throwError "A constant in the theorem type is missing"
  -- Proof irrelevance: a lemma's statement is part of the meaning, its proof is not.
  -- Binding proofs would fail an honest check after a `sorry` there is filled in.
  let value := if theoremInfo info then none else info.value? (allowOpaque := true)
  -- An inductive type's meaning is its constructors, which carry no value of their own.
  let ctors := match info with
    | .inductInfo inductive_ => inductive_.ctors.toArray
    | _ => #[]
  let refs := info.type.getUsedConstants ++ (value.map (·.getUsedConstants)).getD #[] ++ ctors
  typeDefinitions env (refs.toList ++ tail) (seen.insert name)
    (definitions.push (name, info.levelParams, info.type, value))

/-- The source file of a library module: Lake keeps a package's built modules in `<package>/.lake/build/lib/lean`,
beside its sources. -/
def librarySourcePath (modul : Name) : IO (Option System.FilePath) := do
  let relative := "/".intercalate (modul.components.map toString)
  let suffix := "/.lake/build/lib/lean"
  for entry in ← searchPathRef.get do
    let directory := entry.toString
    if directory.endsWith suffix && (← (entry / (relative ++ ".olean")).pathExists) then
      return some (System.FilePath.mk (directory.dropEnd suffix.length).toString / (relative ++ ".lean"))
  return none

def propValued (type : Expr) : MetaM Bool :=
  forallTelescopeReducing type fun _ body => return body.isProp

def maxLibraryDefinitions : Nat := 16
def maxLibrarySource : Nat := 32 * 1024

/-- #179 (CH-55329): the pinned library's predicates the theorem type uses, directly or through the project
definitions it uses: Mathlib's Prop-valued definitions, classes and structures, each as its declaration's source lines,
for the blind back-translation (which otherwise reads only their names). The theorem type's own come first, then
those of its project definitions, each group in name order; at most `maxLibraryDefinitions`. -/
def libraryDefinitions (info : ConstantInfo) : MetaM (Array LibraryDefinition) := do
  let env ← getEnv
  let used ← typeDefinitions env info.type.getUsedConstants.toList {} #[]
  let sorted (names : Array Name) := names.qsort (fun a b => toString a < toString b)
  let direct := sorted info.type.getUsedConstants
  let indirect := sorted (used.foldl (fun names (_, _, type, value) =>
    names ++ type.getUsedConstants ++ (value.map (·.getUsedConstants)).getD #[]) #[])
  let mut seen : NameSet := {}
  let mut found : Array LibraryDefinition := #[]
  for name in direct ++ indirect do
    if found.size >= maxLibraryDefinitions then break
    if seen.contains name then continue
    seen := seen.insert name
    let some modul := moduleName env name | continue
    unless (`Mathlib).isPrefixOf modul do continue
    let some constant := env.find? name | continue
    unless (match constant with | .defnInfo _ | .inductInfo _ => true | _ => false) do continue
    unless (← propValued constant.type) do continue
    let some ranges ← findDeclarationRanges? name | continue
    let some path ← librarySourcePath modul | continue
    let first := ranges.range.pos.line
    let last := ranges.range.endPos.line
    if first == 0 || last < first then continue
    -- An aid to reading only: a source that cannot be read leaves it out, never the freeze.
    let text? ← try pure (some (← IO.FS.readFile path)) catch _ => pure none
    let some text := text? | continue
    let source := "\n".intercalate (((text.splitOn "\n").drop (first - 1)).take (last - first + 1))
    let shown := toString name
    -- The client counts UTF-16 units; a UTF-8 size bounds them.
    if source.isEmpty || source.utf8ByteSize > maxLibrarySource || shown.utf8ByteSize > 500 then continue
    found := found.push { name := shown, source }
  return found

abbrev ExpressionTable := ExprStructMap Nat × Array Json

-- Number nodes in dependency order. Keep the elaborated constructors and their
-- fields, but emit a shared subexpression only once.
partial def internExpression (expr : Expr) : StateM ExpressionTable Nat := do
  if let some index := (← get).1.get? ⟨expr⟩ then return index
  let node ← match expr with
    | .bvar i => pure #[toJson "bvar", toJson i]
    | .fvar id => pure #[toJson "fvar", toJson (reprStr id)]
    | .mvar id => pure #[toJson "mvar", toJson (reprStr id)]
    | .sort level => pure #[toJson "sort", toJson (reprStr level)]
    | .const name levels => pure #[toJson "const", toJson (reprStr name), toJson (levels.map reprStr)]
    | .app fn arg => pure #[toJson "app", toJson (← internExpression fn), toJson (← internExpression arg)]
    | .lam name type body binder | .forallE name type body binder =>
      pure #[toJson (if expr.isLambda then "lam" else "forall"), toJson (reprStr name),
        toJson (← internExpression type), toJson (← internExpression body), toJson (reprStr binder)]
    | .letE name type value body nondep =>
      pure #[toJson "let", toJson (reprStr name), toJson (← internExpression type),
        toJson (← internExpression value), toJson (← internExpression body), toJson nondep]
    | .lit literal => pure #[toJson "lit", toJson (reprStr literal)]
    | .mdata data body => pure #[toJson "metadata", toJson (reprStr data), toJson (← internExpression body)]
    | .proj name field body =>
      pure #[toJson "proj", toJson (reprStr name), toJson field, toJson (← internExpression body)]
  let (indices, nodes) ← get
  let index := nodes.size
  set (indices.insert ⟨expr⟩ index, nodes.push (.arr node))
  return index

def compactTypeRepresentation
    (info : ConstantInfo) (definitions : Array (Name × List Name × Expr × Option Expr)) : String := Id.run do
  let encode : StateM ExpressionTable (Nat × Array Json) := do
    let main ← internExpression info.type
    let definitions ← definitions.mapM fun (name, levels, type, value) => do
      let type ← internExpression type
      let value ← value.mapM internExpression
      return Json.arr #[toJson (reprStr name), toJson (levels.map reprStr), toJson type, toJson value]
    return (main, definitions)
  let ((main, definitions), (_, nodes)) := encode.run ({}, #[])
  return (Json.mkObj [
    ("format", toJson "expr-table-v1"),
    ("theorem", Json.arr #[toJson (info.levelParams.map reprStr), toJson main]),
    ("definitions", toJson definitions),
    ("nodes", toJson nodes)
  ]).compress

def typeRepresentation (info : ConstantInfo) (draft compact : Bool) : MetaM String := do
  let used ← typeDefinitions (← getEnv) info.type.getUsedConstants.toList {} #[]
  -- A statement whose meaning depends on `sorry` can never be completed unchanged.
  if draft && (info.type.getUsedConstants.contains ``sorryAx ||
      used.any fun (_, _, type, value) => type.getUsedConstants.contains ``sorryAx ||
        value.any (·.getUsedConstants.contains ``sorryAx)) then
    throwError "The theorem statement or a definition it uses depends on sorry"
  let definitions := used.qsort (fun a b => toString a.1 < toString b.1)
  if compact then return compactTypeRepresentation info definitions
  return reprStr (info.levelParams, info.type, definitions)

def declarationsIn (env : Environment) (modul : Name) : Array ConstantInfo :=
  env.constants.fold (fun found name info =>
    if moduleName env name == some modul then found.push info else found) #[]

def userName (name : Name) : Name :=
  (privateToUserName? name).getD name

def findMain (env : Environment) (modul : Name) (identifier : String) : MetaM ConstantInfo := do
  let candidates := (declarationsIn env modul).filter fun info =>
    theoremInfo info && (toString info.name == identifier || toString (userName info.name) == identifier)
  match candidates.toList with
  | [info] => pure info
  | _ => throwError "The exact main theorem is missing or ambiguous in {modul}"

/-- Axioms reached by walking declaration bodies. Lean's `collectAxioms` would instead trust
the axiom lists recorded in imported compiled files, which the build could have rewritten. -/
structure AxiomWalk where
  done : NameMap (Array Name) := {}
  /-- Tarjan discovery index of each constant whose strongly connected component is still open. -/
  index : NameMap Nat := {}
  found : NameMap NameSet := {}
  stack : Array Name := #[]
  next : Nat := 0

/-- Larger than every discovery index: no open component was reached. -/
def unreached : Nat := 2 ^ 62

/-- Every constant is visited once. Constants that reach each other, such as an inductive type
and its constructors, form one component and receive the component's complete axiom set when
it closes, so no partial set is ever cached. Returns the axioms found and the lowest open index
reached. -/
partial def bodyAxioms (env : Environment) (name : Name) : StateM AxiomWalk (NameSet × Nat) := do
  if let some found := (← get).done.find? name then return (found.foldl (·.insert ·) {}, unreached)
  if let some open_ := (← get).index.find? name then
    return (((← get).found.find? name).getD {}, open_)
  let own := (← get).next
  modify fun s => { s with index := s.index.insert name own, stack := s.stack.push name, next := own + 1 }
  let (children, isAxiom) := match env.find? name with
    | some (.axiomInfo info) => ([info.type], true)
    | some (.defnInfo info) => ([info.type, info.value], false)
    | some (.thmInfo info) => ([info.type, info.value], false)
    | some (.opaqueInfo info) => ([info.type, info.value], false)
    | some (.inductInfo info) => (info.type :: info.ctors.map mkConst, false)
    | some info => ([info.type], false)
    | none => ([], false)
  let mut found : NameSet := if isAxiom then ({} : NameSet).insert name else {}
  let mut low := own
  for expr in children do
    for used in expr.getUsedConstants do
      let (axioms, reached) ← bodyAxioms env used
      found := axioms.foldl (·.insert ·) found
      low := min low reached
  modify fun s => { s with found := s.found.insert name found }
  if low < own then return (found, low)
  -- `name` closes its component: every member gets the component's complete set.
  let sorted := found.toArray.qsort Name.lt
  let mut walk ← get
  repeat
    let some member := walk.stack.back? | break
    walk := { walk with
      stack := walk.stack.pop
      index := walk.index.erase member
      found := walk.found.erase member
      done := walk.done.insert member sorted }
    if member == name then break
  set walk
  return (found, unreached)

/-- One cache per audit, shared by every declaration it renders. -/
abbrev AxiomCache := IO.Ref AxiomWalk

def axiomsOf (axiomCache : AxiomCache) (name : Name) : MetaM (Array Name) := do
  let ((found, _), walk) := (bodyAxioms (← getEnv) name).run (← axiomCache.get)
  axiomCache.set walk
  return found.toArray.qsort Name.lt

/-- In a historical layout we may hide binder types only if the visible value or
    application determines the same kernel expression, without unfolding a type alias.
    Only displayed terms count as evidence. A hidden `let` annotation says nothing about its
    value's binders, and `Expr.equal` (unlike `==`) keeps binder visibility, which decides how
    the displayed applications elaborate. The check does not replay elaboration, so a domain
    that Lean would infer from the lambda's body is deliberately left unconfirmed. -/
partial def inferredBinderTypes (e : Expr) (expected : Option Expr := none) :
    MonadCacheT (ExprStructEq × Option ExprStructEq) Bool MetaM Bool :=
  checkCache ((⟨e⟩ : ExprStructEq), expected.map ExprStructEq.mk) fun _ => withIncRecDepth do
    match e with
    | .letE name type value body _ =>
      unless (← inferType value).equal type && (← inferredBinderTypes type) &&
          (← inferredBinderTypes value) do return false
      withLetDecl name type value fun x => inferredBinderTypes (body.instantiate1 x) expected
    | .lam name type body bi =>
      let some domain := expected | return false
      let .forallE _ arg result expectedInfo ← whnf domain | return false
      -- A binder of another visibility would elaborate against a different part of the expected type.
      unless bi == expectedInfo && arg.equal type && (← inferredBinderTypes type) do return false
      withLocalDecl name bi type fun x =>
        inferredBinderTypes (body.instantiate1 x) (some (result.instantiate1 x))
    | .forallE name type body bi =>
      unless ← inferredBinderTypes type do return false
      withLocalDecl name bi type fun x => inferredBinderTypes (body.instantiate1 x)
    | .app fn arg =>
      unless ← inferredBinderTypes fn do return false
      let .forallE _ domain _ _ ← whnf (← inferType fn) | return false
      inferredBinderTypes arg (some domain)
    | .mdata _ body => inferredBinderTypes body expected
    | .proj _ _ body => inferredBinderTypes body
    | _ => return true

/-- Lean prints consecutive binders as one group `(f g : T)` when their types are `==`, which
    ignores binder visibility inside `T`, and shows only the last type. Report a type where that
    would state another binder's type with the wrong visibility. Binder names never change the
    kernel meaning, so they are erased before the exact comparison. -/
def groupsDistinctBinders (type : Expr) : CoreM Bool := do
  let erased ← Core.transform type (post := fun e => return .done (match e with
    | .forallE _ domain body info => .forallE .anonymous domain body info
    | .lam _ domain body info => .lam .anonymous domain body info
    | .letE _ type value body nondep => .letE .anonymous type value body nondep
    | e => e))
  return (erased.find? fun e =>
    let grouped (domain next : Expr) (info : BinderInfo) :=
      -- The printer compares both domains over the same outer variables, so a grouped domain
      -- cannot mention this binder. Instance binders are never grouped.
      next.binderInfo == info && info != .instImplicit && !next.bindingDomain!.hasLooseBVar 0 &&
        (let lowered := next.bindingDomain!.lowerLooseBVars 1 1
         lowered == domain && !lowered.equal domain)
    match e with
    | .forallE _ domain next@(.forallE ..) info => grouped domain next info
    | .lam _ domain next@(.lam ..) info => grouped domain next info
    | _ => false).isSome

/-- Read a known extension's entries from the pinned dependencies already
    present in the constants-only import. Project extension entries and module
    initializers are never enabled. -/
def trustedEntries {α β σ : Type} [Inhabited σ] (ext : PersistentEnvExtension α β σ)
    (env : Environment) (indices : Array ModuleIdx) : IO Environment := do
  let entries := indices.map (ext.getModuleEntries env)
  let state ← ext.addImportedFn entries { env := env, opts := {} }
  return ext.setState env state

def coreParserModule (modul : Name) : Bool :=
  #[`Init, `Lean, `Std].any (·.isPrefixOf modul)

def displayImports (env : Environment) : Array Name :=
  env.header.moduleNames.filter trustedModule

def displayEnvironment (env : Environment) (imports : Array Name) (displayRoot : Option Name := none) : IO Environment := do
  -- The proof may have dropped unused imports from the original draft. Extend
  -- only the temporary constants-only display environment with the missing
  -- pinned modules. The proof audit continues in its original environment.
  let missing := imports.filter fun name => (env.getModuleIdx? name).isNone
  let env ← if missing.isEmpty then pure env else do
    let some root := displayRoot | throw (IO.userError "The approved statement module is unavailable")
    -- Import the main declaration's module, not Verification.lean and its
    -- proof-only helpers, which can use names from the omitted draft imports.
    importModules (#[{ module := root }] ++ missing.map (fun name => { module := name })) {}
      (loadExts := false)
  let indices ← imports.mapM fun name => do
    let some index := env.getModuleIdx? name
      | throw (IO.userError "An approved instance display import is unavailable")
    return index
  let parserIndices := indices.zip imports |>.filterMap fun (index, name) =>
    if coreParserModule name then some index else none
  let env ← trustedEntries classExtension env indices
  let env ← trustedEntries Meta.instanceExtension.ext env indices
  let env ← trustedEntries Meta.defaultInstanceExtension env indices
  -- Fully explicit printing can still use core syntax such as `nat_lit`.
  -- The parser only gets entries from the immutable Lean distribution.
  trustedEntries Parser.parserExtension.ext env parserIndices

structure InstancePositions where
  options : PrettyPrinter.Delaborator.OptionsPerPos := {}
  visits : Nat := 0
  checked : Nat := 0
  canonical : Nat := 0

/-- Track the explicit printer's argument positions. A non-canonical argument
    stays visible. When a whole argument matches, its descendants are hidden
    by the very same certificate and do not add more placeholders. -/
partial def instancePositions (e : Expr) (pos : SubExpr.Pos) : StateRefT InstancePositions MetaM Unit :=
    withIncRecDepth do
  modify fun s => { s with visits := s.visits + 1 }
  if (← get).visits > 65536 then
    throwError "The complete Lean type cannot be displayed within the statement limit (instance inspection limit)"
  match e with
  | .forallE name type body bi | .lam name type body bi =>
    instancePositions type pos.pushBindingDomain
    withLocalDecl name bi type fun x => instancePositions (body.instantiate1 x) pos.pushBindingBody
  | .letE name type value body nondep =>
    instancePositions type pos.pushLetVarType
    instancePositions value pos.pushLetValue
    withLetDecl name type value (nondep := nondep) fun x =>
      instancePositions (body.instantiate1 x) pos.pushLetBody
  | .app .. =>
    let head := e.getAppFn
    let args := e.getAppArgs
    instancePositions head (pos.pushNaryFn args.size)
    let mut fnType ← inferType head
    for i in *...args.size do
      let arg := args[i]!
      let argPos := pos.pushNaryArg args.size i
      let fnTypeReduced ← if fnType.isForall then pure fnType else withTransparency .all (whnf fnType)
      let .forallE _ domain body bi := fnTypeReduced
        | throwError "The complete Lean type cannot be displayed within the statement limit (unknown argument position)"
      let mut canonical := false
      if bi.isInstImplicit then
        modify fun s => { s with checked := s.checked + 1 }
        -- A bounded synthesis failure cannot certify this slot. Keep the
        -- original argument explicit and let the reconstruction check handle
        -- the complete display. Runtime interrupts still propagate.
        canonical ← tryCatchRuntimeEx (withNewMCtxDepth do
          if (← isClass? domain).isSome then
            let result ← trySynthInstance domain
            if let .some synthesized := result then
              return synthesized.equal arg
          return false) fun ex => do
            match ex with
            | .error .. => pure false
            | _ => throw ex
      if canonical then
        modify fun s => { s with
          options := s.options.insertAt argPos `pp.instances (.ofBool false)
          canonical := s.canonical + 1 }
      else
        instancePositions arg argPos
      fnType := body.instantiate1 arg
  | .mdata _ body => instancePositions body pos
  | .proj _ _ body => instancePositions body pos.pushProj
  | _ => pure ()

/-- Ignore pretty-printer binder renaming and elaboration metadata, but keep binder
    visibility, every application argument, and the exact constants and universes. -/
def comparableDisplay (e : Expr) : MetaM Expr :=
  Core.transform e (post := fun expr => return .done (match expr with
    | .forallE _ domain body bi => .forallE .anonymous domain body bi
    | .lam _ domain body bi => .lam .anonymous domain body bi
    | .letE _ type value body nondep => .letE .anonymous type value body nondep
    | .mdata _ body => body
    | _ => expr))

partial def countHoles (stx : Syntax) : Nat :=
  if stx.isOfKind ``Parser.Term.hole then 1
  else stx.getArgs.foldl (fun count child => count + countHoles child) 0

def verifiedHoles (info : ConstantInfo) (text : String) (checked : Nat) : MetaM (Option Nat) :=
    withNewMCtxDepth do
  let .ok term := Parser.runParserCategory (← getEnv) `term text | return none
  let holes := countHoles term
  -- The formatter can print one copy of a shared binder type, so the number
  -- of visible placeholders may be lower than the number of checked positions.
  if holes == 0 || holes > checked then return none
  let reconstructed ← Elab.Term.TermElabM.run' <| Elab.Term.withoutErrToSorry <| Elab.Term.withLevelNames info.levelParams do
    let result ← Elab.Term.elabTerm term none
    Elab.Term.synthesizeSyntheticMVarsNoPostponing
    instantiateMVars result
  if reconstructed.hasMVar || !(← comparableDisplay reconstructed).equal (← comparableDisplay info.type) then
    return none
  return some holes

/-- The length the client measures: UTF-16 code units. -/
def utf16Size (s : String) : Nat := s.foldl (fun n c => n + if c.toNat > 65535 then 2 else 1) 0

def displayLimitMessage := "The complete Lean type cannot be displayed within the statement limit"

def approvalType (info : ConstantInfo) (positions : PrettyPrinter.Delaborator.OptionsPerPos := {}) :
    MetaM (Except String String) :=
  tryCatchRuntimeEx (withOptions (fun opts =>
    opts.setBool `pp.all true |>.setBool `pp.explicit true |>.setBool `pp.fullNames true
      |>.setBool `pp.universes true |>.setBool `pp.fieldNotation false |>.setBool `pp.instances true
      |>.setBool `pp.motives.all true |>.set `pp.maxSteps (65536 : Nat)) do
    if ← groupsDistinctBinders info.type then
      return .error (displayLimitMessage ++ " (grouped binder types)")
    if (← getOptions).getBool `coldharvest.historicalLayout false then
      unless ← (inferredBinderTypes info.type).run do
        return .error (displayLimitMessage ++ " (unconfirmed binder type)")
    let term ← PrettyPrinter.delab info.type positions
    if (term.raw.find? (·.isOfKind ``Parser.Term.omission)).isSome then
      return .error (displayLimitMessage ++ " (printer omitted part of the type)")
    let explicit ← PrettyPrinter.ppTerm term
    let initial := explicit.pretty
    if utf16Size initial ≤ 64 * 1024 then return .ok initial
    let wide := explicit.pretty 65536
    let size := utf16Size wide
    if size ≤ 64 * 1024 then return .ok wide
    return .error s!"{displayLimitMessage} ({size} UTF-16 code units, limit 65536)") fun ex => do
    if ex.isMaxRecDepth || ex.toMessageData.hasTag (· == `nested.runtime.maxRecDepth) then
      return .error (displayLimitMessage ++ " (printer recursion)")
    throw ex

def approvalDisplay (info : ConstantInfo) (imports : Option (Array Name)) :
    MetaM (String × Option InstanceElision) :=
  tryCatchRuntimeEx (do
    let some imports := imports | do
      match ← approvalType info with
      | .ok text => return (text, none)
      | .error message => throwError "{message}"
    let original ← getEnv
    let env ← displayEnvironment original imports (moduleName original info.name)
    withEnv env <| withFreshCache do
      let (_, positions) ← (instancePositions info.type SubExpr.Pos.root).run {}
      if positions.canonical == 0 then throwError "{displayLimitMessage} (no canonical instance arguments to elide)"
      let .ok text ← approvalType info positions.options
        | throwError "{displayLimitMessage} (elided display still exceeds the limit)"
      let result ← try verifiedHoles info text positions.canonical catch
        | .error .. => pure none
        | ex => throw ex
      let some holes := result
        | throwError "{displayLimitMessage} (elided display did not reconstruct the original type)"
      return (text, some { checked := positions.checked, elided := holes, imports := imports.map toString })) fun ex => do
    if ex.isMaxRecDepth || ex.toMessageData.hasTag (· == `nested.runtime.maxRecDepth) then
      throwError "{displayLimitMessage} (printer recursion)"
    throw ex

def render (axiomCache : AxiomCache) (info : ConstantInfo) (role : String) (compact qualified : Bool)
    (draft : Bool := false) (representation : Bool := true) (imports : Option (Array Name) := none) :
    MetaM Observation := do
  let (elaboratedType, instanceElision) ← if qualified && role == "main" then
    approvalDisplay info imports
  else do
    let printType (explicit : Bool) := withOptions (fun opts =>
      opts.setBool `pp.fullNames true |>.setBool `pp.universes true |>.setBool `pp.explicit explicit) do
      ppExpr info.type
    let initial := (← printType true).pretty
    let text ← if compact && !qualified && initial.utf8ByteSize > 64 * 1024 then
      pure (← printType false).pretty
    else pure initial
    pure (text, none)
  -- Draft acceptance binds the type and its definitions. Axiom evidence is
  -- collected from the completed proof during the final audit.
  let axioms ← if compact && draft then pure #[] else axiomsOf axiomCache info.name
  return {
    declaration := toString (if role == "main" then userName info.name else info.name)
    elaboratedType
    instanceElision
    typeRepresentation := ← if role == "main" && representation then
      some <$> typeRepresentation info draft compact else pure none
    axioms := axioms.map toString
    role
    -- Only a freeze reads them, for the blind back-translation of the type it freezes.
    libraryDefinitions := ← if role == "main" && representation && draft then
      libraryDefinitions info else pure #[]
  }

def getNativeSite (env : Environment) (axiomName : Name) : MetaM (Option NativeSite) := do
  let some (.axiomInfo info) := env.find? axiomName | return none
  let name := toString axiomName
  if (name.splitOn "._native.native_decide.ax_").length != 2 then return none
  let args := info.type.getAppArgs
  if info.isUnsafe || !info.type.isAppOfArity ``Eq 3 then return none
  if !(args[0]!.isConstOf ``Bool && args[2]!.isConstOf ``Bool.true) || args[1]!.hasMVar || args[1]!.hasFVar then
    return none
  -- The range and generated name establish the expected source location. Check the
  -- asserted Boolean independently using kernel reduction over the compiled declarations.
  let reflexive : Declaration := .thmDecl {
    name := .str axiomName "checkedNative"
    levelParams := info.levelParams
    type := info.type
    value := mkApp2 (mkConst ``Eq.refl [1]) (mkConst ``Bool) (mkConst ``Bool.true)
  }
  -- The kernel compares the thread's cumulative heartbeat count with this limit, so the budget
  -- is relative to the work already done. It matches Lean's default per-declaration budget.
  let limit := (← IO.getNumHeartbeats) + 200000000
  if let .error _ := env.addDeclCore limit.toUSize 4096 reflexive none then return none
  let some modul := moduleName env axiomName | return none
  let some range ← findDeclarationRanges? axiomName | return none
  let range := range.range
  return some {
    name
    modul := toString modul
    line := range.pos.line
    column := range.charUtf16
    endLine := range.endPos.line
    endColumn := range.endCharUtf16
  }

def trustedType (env : Environment) (type : Expr) : Bool :=
  type.find? (fun expr => match expr with
    | .const name _ | .proj name _ _ => !trustedConstant env name
    | _ => false) |>.isNone

/-- A trusted definition whose declared result is `Prop`, such as `Not`, `Set.Subset` or
`Function.Injective`, names a proposition with its own meaning and is never unfolded. Generic
wrappers such as `id`, `Function.const` or `ite` merely compute a proposition. -/
def namedProposition (env : Environment) (name : Name) : MetaM Bool := do
  if !trustedConstant env name then return false
  let some info := env.find? name | return true
  forallTelescope info.type fun _ result => return result.isProp

/-- Expose binders hidden behind leading `let`s, project definitions or generic wrappers. -/
partial def exposeHead (env : Environment) (type : Expr) (fuel : Nat := 256) : MetaM Expr := do
  if fuel == 0 then throwError "The theorem statement unfolds too deeply"
  -- Beta, zeta, iota and reducible or instance unfolding, which keeps `Not` folded.
  let type ← withTransparency .instances (whnf type)
  let .const name _ := type.getAppFn | return type
  if ← namedProposition env name then return type
  match ← withTransparency .all (unfoldDefinition? type) with
  | some unfolded => exposeHead env unfolded (fuel - 1)
  | none => return type

partial def leadingBinders (env : Environment) (type : Expr) (binders : Array Expr)
    (k : Array Expr → MetaM α) : MetaM α := do
  match ← exposeHead env type with
  | .forallE name domain body info =>
    withLocalDecl name info domain fun binder =>
      leadingBinders env (body.instantiate1 binder) (binders.push binder) k
  | _ => k binders

def existentialWitness (binders : Array Expr) : MetaM Expr := do
  let mut body := mkConst ``True
  for binder in binders.reverse do
    let domain ← inferType binder
    let pred ← mkLambdaFVars #[binder] body
    body ← mkAppOptM ``Exists #[some domain, some pred]
  return body

/-- A citation supplies only its designated binders. The conditional witness still
establishes joint existence for the entire telescope under those published premises. -/
def witnessType (env : Environment) (type : Expr) (groups : Array (Array Nat)) : MetaM (Option Expr) :=
  leadingBinders env type #[] fun binders => do
    let mut body ← existentialWitness binders
    let mut used : Array Nat := #[]
    for group in groups.reverse do
      if group.isEmpty then throwError "A cited theorem has no binder positions"
      for pos in group do
        if pos == 0 || pos > binders.size || used.contains pos then
          throwError "A cited binder position is outside the theorem or occurs twice"
        used := used.push pos
      let mut selected := #[]
      for i in [:binders.size] do
        if group.contains (i+1) then selected := selected.push binders[i]!
      let premise ← existentialWitness selected
      if premise.hasFVar then throwError "A cited premise depends on a binder outside its group"
      body ← mkArrow premise body
    return if binders.isEmpty then none else some body

/-- Universe parameter names are local to each declaration. The candidate's own universe
parameters may take any levels, while `expected` keeps its parameters fixed unless
`flexible` lists them. Smart unfolding is off, as in the kernel: with it, a project function
defined by structural recursion and applied to a bound variable never unfolds, so no
restatement in Lean/Mathlib terms could match a type that uses one (CH-55532). Definitional
equality itself is unchanged; a different type is still refused. -/
def matchesType (candidate : ConstantInfo) (expected : Expr) (flexible : List Name := []) :
    MetaM Bool := withoutModifyingState do
  let candidateType := candidate.type.instantiateLevelParams candidate.levelParams
    (← candidate.levelParams.mapM fun _ => mkFreshLevelMVar)
  let expected := expected.instantiateLevelParams flexible (← flexible.mapM fun _ => mkFreshLevelMVar)
  withOptions (fun options => smartUnfolding.set options false) <|
    withTransparency .all (isDefEq candidateType expected)

/-- CH-125565. A project inductive at the head of a surviving type cannot unfold to
trusted constants. Reduce the whole application first: a wrapper, projection or unused
argument can erase the dependency. Proof irrelevance permits different proof terms,
but the propositions they prove still have to match. -/
partial def projectInductive (env : Environment) (e : Expr) :
    MonadCacheT Expr (Option Name) MetaM (Option Name) :=
  checkCache e fun _ => withIncRecDepth do
    if trustedType env e || (← isProof e) then return none
    let reduced := (← whnf e).consumeMData
    match reduced with
    | .forallE name domain body bi | .lam name domain body bi =>
      if let some found ← projectInductive env domain then return some found
      withLocalDecl name bi domain fun x => projectInductive env (body.instantiate1 x)
    | _ =>
      match reduced.getAppFn with
      | .const name _ =>
        if !trustedConstant env name then
          match env.find? name with
          | some (.inductInfo _) => return some name
          | some (.ctorInfo ctor) => return some ctor.induct
          | _ => pure ()
      | .proj _ _ base =>
        if let some found ← projectInductive env base then return some found
      | _ => pure ()
      for arg in reduced.getAppArgs do
        if let some found ← projectInductive env arg then return some found
      return none

/-- This negative check runs only for generated drafts. Avoid unfolding a whole
mathematical development when its definition closure contains no project inductive.
The final audit still requires actual trusted theorems matching both types. -/
def checkDraftRestatement (env : Environment) (type : Expr) (required : Option Expr) :
    MetaM DraftRestatement := do
  let used ← typeDefinitions env type.getUsedConstants.toList {} #[]
  unless used.any (fun (name, _) => (env.find? name).any (· matches .inductInfo _)) do
    return ⟨none, none⟩
  -- Cited groups were checked before rendering. Only uncited drafts still need their telescope.
  let required ← if required.isSome then pure required else witnessType env type #[]
  let check (e : Expr) := do
    let found ← (projectInductive env e).run
    pure (found.map fun name => toString (userName name))
  withOptions (fun options => smartUnfolding.set options false) <|
    withTransparency .all do
      let main ← check type
      let witness ← match required with
        | some expected => check expected
        | none => pure none
      return ⟨main, witness⟩

def findLibraryMain (env : Environment) (projectModule : Name) (identifier : String)
    (libraryModule : Name) : MetaM ConstantInfo := do
  unless env.header.moduleNames.contains projectModule do
    throwError "The project source importing the pinned theorem is missing"
  let declaration := identifier.toName
  let some info := env.find? declaration | throwError "The exact library declaration is missing"
  unless theoremInfo info && trustedConstant env declaration && moduleName env declaration == some libraryModule do
    throwError "The declaration does not belong to the pinned source module"
  return info

-- Only the pinned parser's token data is needed to quote names that would
-- collide with Mathlib syntax. Do not load non-core parser code or project entries.
-- Scoped core syntax, such as `end_local_scope` or `aux_def`, keeps its tokens
-- inside its parser entries. A reader who opens that namespace parses them as
-- syntax, so collect those tokens from a separate state and quote them everywhere.
-- The scoped core parsers themselves stay inactive.
def signatureEnvironment (env : Environment) : IO Environment := do
  let imports := displayImports env
  let env ← displayEnvironment env imports
  let ext := Parser.parserExtension.ext
  let modules ← imports.mapM fun name => do
    let some index := env.getModuleIdx? name | throw (IO.userError "Missing pinned parser module")
    return (name, ext.getModuleEntries env index)
  let entries := modules.map fun (name, entries) =>
    if coreParserModule name then entries
    else entries.filterMap (fun
      | .global (.token token) | .scoped _ (.token token) => some (.global (.token token))
      | _ => none)
  let state ← ext.addImportedFn entries { env, opts := {} }
  let scopedCore := modules.filterMap fun (name, entries) =>
    if coreParserModule name then some (entries.map fun | .scoped _ entry => .global entry | entry => entry)
    else none
  let scopedState ← ext.addImportedFn scopedCore { env, opts := {} }
  let scopedTokens := (Parser.parserExtension.getState (ext.setState env scopedState)).tokens.values
  return Parser.parserExtension.modifyState (ext.setState env state) fun parserState =>
    { parserState with tokens := scopedTokens.foldl (fun tokens token => tokens.insert token token) parserState.tokens }

-- Print the kernel declaration's signature, including section parameters that are
-- absent from the declaration command in the source file.
open PrettyPrinter Delaborator in
def restatementSignature (info : ConstantInfo) : MetaM (Option String) := do
  let expression := Expr.const info.name (info.levelParams.map mkLevelParam)
  let options := fun (opts : Options) =>
    opts.setBool `pp.fullNames true |>.setBool `pp.proofs true |>.setBool `pp.privateNames false
      |>.setBool `pp.piBinderNames true |>.setBool `pp.universes true |>.setBool `pp.explicit true
      |>.setBool `pp.all true |>.setBool `pp.fieldNotation false |>.setBool `pp.motives.all true
      |>.set `pp.maxSteps (65536 : Nat)
  if ← groupsDistinctBinders info.type then return none
  let env ← getEnv
  let syntaxEnv ← signatureEnvironment env
  withEnv syntaxEnv <| withFreshCache <| withOptions options do
    -- The declaration-name syntax returned by Lean includes universe arguments
    -- when requested. Print those independently from the exact kernel levels.
    let marker := "coldharvestPrintedSignature"
    let placeholder := mkIdent marker.toName
    let nameCounter ← IO.mkRef (0 : Nat)
    let renamed ← Core.transform info.type (post := fun e => do
      match e with
      | .forallE n domain body .instImplicit =>
        if n.hasMacroScopes && body.hasLooseBVar 0 then
          let i ← nameCounter.modifyGet (fun i => (i, i + 1))
          return .done (.forallE (Name.mkSimple ("coldharvestInstance" ++ toString i)) domain body .instImplicit)
        return .done e
      | _ => return .done e)
    let stx ← if (← nameCounter.get) == 0 then do
        let (stx, _) ← delabCore expression (delab := delabConstWithSignature false)
        let `(declSigWithId| $_:ident $binders* : $result) := stx | return none
        pure (some (← `(declSigWithId| $placeholder:ident $binders* : $result)))
      else do
        -- A referenced anonymous instance needs a visible name. The binder
        -- names do not change the kernel type; re-elaboration below proves it.
        let (ty, _) ← delabCore renamed (delab := delabForallWithSignature)
        pure (some (← `(declSigWithId| $placeholder:ident : $ty)))
    let some stx := stx | return none
    if (stx.raw.find? (·.isOfKind ``Parser.Term.omission)).isSome then return none
    let formatted ← ppTerm ⟨stx.raw⟩
    let printed := formatted.pretty
    unless printed.startsWith marker do return none
    let tokens := Parser.getTokenTable syntaxEnv
    let printName := fun (name : Name) => name.toStringWithSep "." true (fun component => (tokens.find? component).isSome)
    let name := printName (userName info.name)
    let universes := if info.levelParams.isEmpty then "" else
      ".{" ++ String.intercalate ", " (info.levelParams.map printName) ++ "}"
    let text := "theorem " ++ name ++ universes ++ (printed.drop marker.length).toString
    if text.utf8ByteSize > 256 * 1024 then return none
    -- Parse and re-elaborate the actual formatted binders and conclusion. The
    -- parser alone would accept a lost variable reference printed as a hole.
    withEnv syntaxEnv <| withFreshCache do
      let .ok command := Parser.runParserCategory (← getEnv) `command (text ++ " := sorry") | return none
      let some declId := command.find? (·.isOfKind ``Parser.Command.declId) | return none
      unless declId[0].getId == userName info.name do return none
      let some sig := command.find? (·.isOfKind ``Parser.Command.declSig) | return none
      let binders : Array (TSyntax ``Parser.Term.bracketedBinder) := sig[0].getArgs.map TSyntax.mk
      let result : Term := ⟨sig[1][1]⟩
      let printedType ← if binders.isEmpty then pure result else `(∀ $binders*, $result)
      let sameType ← withoutModifyingState <|
        withTheReader Core.Context (fun context => { context with maxHeartbeats := 100_000_000 }) <|
        withCurrHeartbeats do
          let actual ← Elab.Term.TermElabM.run' <| Elab.Term.withoutErrToSorry <| Elab.Term.withLevelNames info.levelParams do
            let actual ← Elab.Term.elabType printedType
            Elab.Term.synthesizeSyntheticMVarsNoPostponing
            instantiateMVars actual
          if actual.hasMVar || actual.hasSorry then return false
          return (← comparableDisplay actual).equal (← comparableDisplay info.type)
      return if sameType then some text else none

def scan (mainModule : Name) (identifier : String) (final compact qualified : Bool) (projectModules : List String)
    (libraryModule : Option Name) (groups : Array (Array Nat)) (representation : Bool := true)
    (forExport : Bool := false) (imports : Option (Array Name) := none)
    (generatedDraft : Bool := false) : MetaM Audit := do
  let env ← getEnv
  let modules := projectModules.toArray.filter fun name => env.header.moduleNames.contains name.toName
  let main ← match libraryModule with
    | some library => findLibraryMain env mainModule identifier library
    | none => findMain env mainModule identifier
  -- Diagnose invalid cited binder positions before an oversized display can mask them.
  let required ← if final || !groups.isEmpty then witnessType env main.type groups else pure none
  let axiomCache ← IO.mkRef {}
  let mut declarations := #[← render axiomCache main "main" compact qualified (draft := !final)
    (representation := representation) (imports := imports)]
  if !final then
    if generatedDraft then
      -- An exhausted reduction cannot certify a clear draft. An interrupt ends the audit; any other stop is
      -- reported, and the client ends the check with it: the same draft would stop the same way again (#179).
      let (result, stop) ← tryCatchRuntimeEx
        (do pure (some (← checkDraftRestatement env main.type required), (none : Option String))) fun ex => do
          if ex.isInterrupt then throw ex
          let text ← ex.toMessageData.toString
          return (none, some (String.ofList (text.toList.take 500)))
      declarations := declarations.modify 0 fun obs =>
        { obs with draftRestatement := result, draftRestatementStop := stop }
    return { declarations, nativeSites := #[], modules, hasRestatement := false, witnessRequired := false, witnessed := false }
  let verification := (declarationsIn env `Verification).filter (·.name != main.name)
  let sorted := verification.qsort (fun a b => toString a.name < toString b.name)
  if sorted.size > 255 then throwError "Too many declarations in Verification.lean"
  let mut selectedRestatement : Option ConstantInfo := none
  for info in sorted do
    if theoremInfo info && trustedType env info.type then
      if ← matchesType info main.type then
        selectedRestatement := some info
        break
  let mut witnessed := false
  for info in sorted do
    let isWitness ← match required with
      | some expected =>
        if theoremInfo info && trustedType env info.type then matchesType info expected (if groups.isEmpty then main.levelParams else [])
        else pure false
      | none => pure false
    let role ← if selectedRestatement.any (·.name == info.name) then pure "restatement"
      else if theoremInfo info && trustedType env info.type && isWitness then do
        witnessed := true
        pure "witness"
      else pure "helper"
    declarations := declarations.push (← render axiomCache info role compact qualified)
  -- Only diagnose near misses after checking every trusted candidate. A project-defined
  -- type can be definitionally equal to the witness without being admissible evidence.
  let mut rejectedWitness : Option RejectedWitness := none
  if !witnessed && selectedRestatement.isSome then
    if let some expected := required then
      for info in sorted do
        if theoremInfo info && !trustedType env info.type then
          if ← matchesType info expected (if groups.isEmpty then main.levelParams else []) then
            let project := info.type.getUsedConstants.filter fun name => !trustedConstant env name
            rejectedWitness := some {
              declaration := toString (userName info.name)
              projectConstants := project.map fun name => toString (userName name)
            }
            break
  let mut nativeSites := #[]
  let mut seen : NameSet := {}
  for info in #[main] ++ sorted do
    for name in ← axiomsOf axiomCache info.name do
      if !seen.contains name then
        seen := seen.insert name
        if let some site ← getNativeSite env name then nativeSites := nativeSites.push site
  let mut roots := #[]
  if forExport then
    for info in #[main] ++ sorted do
      let literal := Name.toStringWithSep "." true info.name
      unless literal.toName == info.name do throwError "A declaration has no round-trippable Lean name literal"
      roots := roots.push literal
  return {
    exportRoots := roots
    separateRestatementSignature := !forExport
    rejectedWitness
    declarations
    nativeSites
    modules
    hasRestatement := selectedRestatement.isSome
    witnessRequired := required.isSome
    witnessed
  }

end ColdHarvestAudit

unsafe def main (args : List String) : IO Unit := do
  let phase :: modul :: declaration :: projectModules := args
    | throw (IO.userError "Expected audit phase, module and declaration")
  if phase == "signature" then
    initSearchPath (← findSysroot)
    let env ← importModules #[{ module := `Verification }] {}
    let (signature, _, _) ← (do
      let info ← ColdHarvestAudit.findMain env `Verification declaration
      unless ColdHarvestAudit.trustedType env info.type do throwError "Untrusted restatement type"
      tryCatchRuntimeEx (ColdHarvestAudit.restatementSignature info) fun _ => pure none
      : MetaM (Option String)).toIO
      { fileName := "<coldharvest-signature>", fileMap := default, maxHeartbeats := 100_000_000 }
      { env }
    IO.println (Json.mkObj [("declaration", toJson declaration), ("signature", toJson signature)]).compress
    return
  let (groups, projectModules) ← match projectModules with
    | "--cited-binders" :: encoded :: rest => do
      let json ← IO.ofExcept (Json.parse encoded)
      let parsed ← IO.ofExcept (fromJson? (α := Array (Array Nat)) json)
      pure (parsed, rest)
    | rest => pure (#[], rest)
  -- A display comparison needs the printed draft type only, not its expression table.
  let forExport := phase.startsWith "export-"
  let phase := if forExport then (phase.drop "export-".length).toString else phase
  let displayOnly := phase.startsWith "display-"
  let phase := if displayOnly then (phase.drop "display-".length).toString else phase
  let historicalLayout := phase.startsWith "historical-layout-"
  let phase := if historicalLayout then (phase.drop "historical-layout-".length).toString else phase
  let allowElision := phase.startsWith "elided-"
  let phase := if allowElision then (phase.drop "elided-".length).toString else phase
  let qualified := allowElision || phase.startsWith "qualified-"
  let compact := qualified || phase.startsWith "compact-"
  let phase := if allowElision then phase else if qualified then (phase.drop 10).toString else if compact then (phase.drop 8).toString else phase
  let isFinal := phase == "check" || phase == "check-import"
  let (libraryModule, projectModules) ← if phase == "draft-import" || phase == "check-import" then
    match projectModules with
    | library :: rest => pure (some library.toName, rest)
    | [] => throw (IO.userError "Expected an exact library module")
    else pure (none, projectModules)
  let imports : Array Import := if isFinal then #[{ module := `Verification }]
    else #[{ module := modul.toName }]
  initSearchPath (← findSysroot)
  -- Never initialize the project, even if an emitted compiled file was replaced.
  let env ← importModules imports {}
  -- A proof-only import may change instance selection. Replay with exactly the
  -- pinned modules and import order that were used to print the approved type.
  let displayImports ← if !allowElision then pure none
    else if !isFinal then pure (some (ColdHarvestAudit.displayImports env))
    else do
      let json ← IO.ofExcept (Json.parse (← IO.FS.readFile "INSTANCE-CONTEXT.json"))
      let names ← IO.ofExcept (fromJson? (α := Array String) json)
      let modules := names.map String.toName
      unless modules.map toString == names && modules.all ColdHarvestAudit.trustedModule do
        throw (IO.userError "Invalid approved instance display imports")
      pure (some modules)
  let (report, _, _) ← (ColdHarvestAudit.scan modul.toName declaration isFinal compact qualified projectModules
      libraryModule groups (representation := !(displayOnly && !isFinal)) (forExport := forExport)
      (imports := displayImports) (generatedDraft := phase == "generated-draft")).toIO
    -- No heartbeat limit: the axiom walk allocates across the whole import closure, and Lean
    -- compares the thread's cumulative count; the sandbox's time limit bounds the audit instead.
    { fileName := "<coldharvest-audit>", fileMap := default, maxHeartbeats := 0,
      -- Match historical layout for nondependent binders and type annotations inferred from a let RHS.
      -- The full printer still exposes all arguments, proofs, and structure fields.
      options := if historicalLayout then ({} : Options).setBool `coldharvest.historicalLayout true
        |>.setBool `pp.piBinderNames false |>.setBool `pp.funBinderTypes false
        |>.setBool `pp.letVarTypes false else {} }
    { env }
  -- A draft reports its main declaration alone. Name its table limit before the overall report cap,
  -- which an oversize table would otherwise reach first.
  if !isFinal then
    if let some table := report.declarations[0]?.bind (·.typeRepresentation) then
      if ColdHarvestAudit.utf16Size table > 512 * 1024 then
        throw (IO.userError "The exact Lean type representation exceeds its size limit")
  let limit := 8 * 1024 * 1024
  let encoded := toJson report
  let withoutSignature := match encoded with
    | .obj fields => (Json.obj (fields.erase "restatementSignature")).compress
    | other => other.compress
  let json := if report.restatementSignature.isNone then withoutSignature else
    let initial := encoded.compress
    if initial.utf8ByteSize >= limit then withoutSignature else initial
  if json.utf8ByteSize >= limit then
    throw (IO.userError "Lean declaration evidence exceeds the 8 MiB audit limit")
  IO.println json

