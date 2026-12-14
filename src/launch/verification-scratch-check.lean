import Lean.Elab.Import
import Lean.Util.Path
import Lean.Setup

open Lean Lean.Elab

private def checkHeader (file : String) : IO Unit := do
  let input ← IO.FS.readFile file
  let (header, _, messages) ← Parser.parseHeader (Parser.mkInputContext input file)
  -- Let the compiler report malformed imports with their source file and position.
  if messages.hasErrors then return
  unless HeaderSyntax.isModule header do
    for imp in HeaderSyntax.imports header do
      let lib : System.FilePath := ".ch-lean-packages/mathlib/.lake/build/lib/lean"
      if ← (modToFilePath lib imp.module "olean").pathExists then
        throw <| IO.userError s!"{file}: add module before the imports. The final Lake build rejects a legacy header importing Mathlib."

private def clearOutputs (stem : String) : IO Unit := do
  for suffix in [".olean", ".olean.private", ".olean.server", ".ir", ".ir.sig"] do
    try IO.FS.removeFile (stem ++ suffix)
    catch
      | .noFileOrDirectory .. => pure ()
      | e => throw e

private def compile (file stem search : String) (flags : Array String) : IO UInt32 := do
  let child ← IO.Process.spawn {
    cmd := (← IO.appPath).toString
    args := flags ++ #["--json", "-o", stem ++ ".olean", "--", file]
    env := #[("LEAN_PATH", some search)]
    stdout := .piped }
  let mut rejected := false
  repeat
    let line ← child.stdout.getLine
    if line.isEmpty then break
    if let .ok message := Json.parse line then
      if let .ok severity := message.getObjValAs? String "severity" then
        if severity == "warning" || severity == "error" then
          -- Keep the compiler's complete diagnostic, including file, severity, line and column.
          IO.eprintln line
          rejected := true
          continue
    IO.print line
  let status ← child.wait
  if rejected || status != 0 then
    clearOutputs stem
    -- A compiler stopped at the memory limit (SIGKILL, 128 + 9) keeps that status for check-lean.sh to name.
    return if status == 137 then 137 else 1
  return 0

def main (args : List String) : IO UInt32 := do
  let file :: search :: flags := args | throw <| IO.userError "expected a Lean source path and pinned search path"
  let stem := (file.dropEnd 5).toString
  if !System.Platform.isOSX then
    clearOutputs stem
    checkHeader file
    return ← compile file stem search flags.toArray
  -- Lean normally resolves the entire work path to infer the module name.
  -- The native sandbox masks scratch ancestors, so use the relative project path
  -- and reject links instead of opening those ancestors.
  let source : System.FilePath := ⟨file⟩
  let components := source.components.filter (fun part => part != "." && !part.isEmpty)
  if source.isAbsolute || components.contains ".." || components.isEmpty then
    throw <| IO.userError "expected a project-relative Lean source path"
  let mut current : System.FilePath := "."
  for part in components.dropLast do
    unless (← current.readDir).any (·.fileName == part) do
      throw <| IO.userError s!"use the exact project directory name: {part}"
    current := current / part
    unless (← current.symlinkMetadata).type == .dir do
      throw <| IO.userError "the Lean source path contains a symbolic link"
  let leaf := components.getLast!
  -- Invalidate an old module even if its source leaf was removed or replaced.
  clearOutputs stem
  unless (← current.readDir).any (·.fileName == leaf) do
    throw <| IO.userError s!"no source with the exact project filename: {file}"
  unless (← (current / leaf).symlinkMetadata).type == .file do
    throw <| IO.userError "the Lean source must be a regular file"
  let name := (System.FilePath.mk leaf).withExtension ""
  let moduleName := (components.dropLast ++ [name.toString]).foldl Name.mkStr Name.anonymous
  checkHeader file
  -- Native shell allowlists need not preserve TMPDIR. Allocate the setup file
  -- within writable scratch using an explicit relative template.
  let temporary ← IO.Process.output { cmd := "/usr/bin/mktemp", args := #[".ch-lean-setup.XXXXXXXX"] }
  if temporary.exitCode != 0 then
    throw <| IO.userError "could not create a private Lean setup file in scratch"
  let setup := temporary.stdout.trimAscii.toString
  try
    let config : ModuleSetup := { name := moduleName }
    IO.FS.writeFile setup (toJson config).compress
    compile file stem search (flags.toArray.push ("--setup=" ++ setup))
  finally
    IO.FS.removeFile setup
