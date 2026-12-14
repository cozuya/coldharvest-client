// Streaming through sha256sum keeps the proof graph out of private captures and public packages.
// A diagnostic (including an exporter panic over a missing name) invalidates the fingerprint.
export const proofExportCommand = `set -uo pipefail
ulimit -f 128
/lean/bin/leanexport --export-unsafe Verification -- "$@" 2>/tmp/export-errors | /usr/bin/sha256sum
status=$?
if [[ -s /tmp/export-errors ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do printf '%s\\n' "$line" >&2; done < /tmp/export-errors
  if [[ "$status" -eq 0 ]]; then status=1; fi
fi
exit "$status"`;

export const proofCertificatePath = 'evidence/proof-export.json';

// Public reader for the pinned Lean environment. Resolve the published spelling to the kernel
// theorem name, including module-private declarations. Only the upstream exporter reads its body.
export const publicationExportRoots = `import Lean

open Lean

def main (args : List String) : IO Unit := do
  let mod :: theoremName :: rest := args | throw <| IO.userError "Expected a theorem and its module"
  let projectModules := rest.takeWhile (· != "--")
  let "--" :: helpers := rest.drop projectModules.length | throw <| IO.userError "Missing declaration inventory"
  initSearchPath (← findSysroot)
  let env ← importModules #[{ module := \`Verification }] {}
  unless projectModules.all (fun m => env.header.moduleNames.contains m.toName) do
    throw <| IO.userError "Verification does not import every checked module"
  let candidates := env.constants.fold (init := #[]) fun names name info => Id.run do
    unless info matches .thmInfo _ do return names
    unless toString name == theoremName || name == theoremName.toName || (privateToUserName? name).any (fun n => toString n == theoremName) do return names
    let some idx := env.getModuleIdxFor? name | return names
    unless env.header.moduleNames[idx.toNat]? == some mod.toName do return names
    return names.push name
  let [name] := candidates.toList | throw <| IO.userError "Expected one checked theorem in its recorded module"
  let localNames := env.constants.fold (init := #[]) fun names n _ => Id.run do
    let some idx := env.getModuleIdxFor? n | return names
    if env.header.moduleNames[idx.toNat]? == some \`Verification then return names.push n
    return names
  let mut roots := #[name]
  for label in helpers do
    let [n] := (localNames.filter (fun n => toString n == label)).toList
      | throw <| IO.userError "Missing or ambiguous checked helper"
    roots := roots.push n
  let literals ← roots.mapM fun n => do
    let literal := Name.toStringWithSep "." true n
    unless literal.toName == n do throw <| IO.userError "A checked declaration has no Lean name literal"
    pure literal
  IO.println (toJson literals).compress
`;
