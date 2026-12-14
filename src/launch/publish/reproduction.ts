import { readFileSync } from 'node:fs';
import { verificationNetworkEnvironmentKeys } from '../verification-toolchain.ts';
import { proofCertificatePath, proofExportCommand } from './proof-export.ts';
import { publicationLimitCheck, publicationScratchBytes, publicationTaskLimit } from './replay-limits.ts';
import {
  verificationCompiledSuffixes,
  verificationDependencies,
  verificationLeanPin as pin,
  verificationMathlibPin,
  verificationPinFiles,
} from '../verification-pins.ts';

export const publicationManifest = 'PACKAGE_SHA256SUMS';
export const publicationReplayPath = 'scripts/replay-lean.sh';

export const publicationTreeDigest = `#!/usr/bin/python3 -I
from pathlib import Path
import hashlib
import os
import stat
import sys

runtime = sys.argv[1:] == ["--runtime"]
if runtime:
    receipt = Path(".lake/publication-runtime.sha256")
    if receipt.is_symlink() or not receipt.is_file():
        raise SystemExit("Install the checksum-verified Lean release for this checkout first.")
    checksum, location = receipt.read_text(encoding="utf-8").splitlines()
    root = Path(location)
    if not root.is_absolute() or root.resolve(strict=True) != root:
        raise SystemExit("Invalid recorded Lean directory")
elif len(sys.argv) == 3 and sys.argv[1] in ("--lean", "--packages"):
    root = Path(sys.argv[2])
else:
    raise SystemExit("Expected --lean or --packages and an installation directory")
digest = hashlib.sha256()
# Git may refresh its derived worktree index on a read. All objects, refs, worktree contents,
# compiled files, link targets, paths and file modes remain part of this local acquisition receipt.
ignored = set(${JSON.stringify(verificationDependencies.map(({ name }) => name + '/.git/index'))})
def walk(directory):
    for entry in sorted(directory.iterdir(), key=lambda path: os.fsencode(path.name)):
        name = entry.relative_to(root).as_posix()
        if sys.argv[1] == "--packages" and name in ignored:
            continue
        mode = entry.lstat().st_mode
        digest.update(os.fsencode(name) + bytes([0]) + str(mode).encode() + bytes([0]))
        if stat.S_ISDIR(mode):
            walk(entry)
        elif stat.S_ISLNK(mode):
            digest.update(os.fsencode(os.readlink(entry)) + bytes([0]))
        elif stat.S_ISREG(mode):
            content = hashlib.sha256()
            with entry.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    content.update(chunk)
            digest.update(content.digest())
        else:
            raise SystemExit("Unexpected dependency file type")
walk(root)
if runtime:
    if digest.hexdigest() != checksum:
        raise SystemExit("The acquired Lean runtime changed. Install the verified distribution in a new directory.")
    print(root)
else:
    print(digest.hexdigest())
`;

// The fetch step captures the complete pinned package tree only after starting from an empty dependency
// directory and completing acquisition. Later restarts compare against that local receipt before using the cache.
export const publicationFetchScript = `#!/usr/bin/env bash
set -euo pipefail
CDPATH= cd "$(dirname "$0")/.."
receipt=.lake/publication-dependencies.sha256
if [ -L .lake ] || [ -L "$receipt" ]; then echo 'Use a fresh checkout for dependencies.' >&2; exit 1; fi
if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != --check ]; }; then exit 2; fi
if [ ! -f "$receipt" ]; then
  if [ "$#" -gt 0 ] || [ -e .lake/packages ] || [ -L .lake/packages ]; then
    echo 'Fetch the locked dependencies in a fresh checkout before replay.' >&2
    exit 1
  fi
  mkdir -p .lake
  distribution=$(/usr/bin/python3 -I scripts/tree-digest.py --runtime)
  private=$(realpath "$(mktemp -d)")
  trap 'rm -rf -- "$private"' EXIT
  mkdir "$private/home" "$private/cache" "$private/tmp"
  mkdir -p "$private/project/.lake"
  mkdir .lake/packages
  ln -s "$(pwd -P)/.lake/packages" "$private/project/.lake/packages"
  log="$private/fetch.log"
  lake="$distribution/bin/lake"
  /usr/bin/python3 -I - "$private" "$lake" <<'PYTHON_FETCH' 2>&1 | tee "$log"
import os
from pathlib import Path
import sys
work, lake = map(Path, sys.argv[1:])
# Only this fixed acquisition project is visible to Lake as project source. The checked
# publication may have its own root modules and globs; those enter only the offline build.
os.chdir(work / "project")
for name, content in ${JSON.stringify(Object.fromEntries(Object.entries(verificationPinFiles).map(([name, bytes]) => [name, bytes.toString('utf8')])))}.items():
    Path(name).write_bytes(content.encode("utf-8"))
env = {name: os.environ[name] for name in ${JSON.stringify(verificationNetworkEnvironmentKeys)} if os.environ.get(name)}
env.update({
    "HOME": str(work / "home"), "XDG_CACHE_HOME": str(work / "cache"),
    "MATHLIB_CACHE_DIR": str(work / "cache/mathlib"), "TMPDIR": str(work / "tmp"),
    "PATH": str(lake.parent) + ":/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0",
})
os.execve(lake, [str(lake), "exe", "cache", "get"], env)
PYTHON_FETCH
  tr -d '\\r' < "$log" | grep -Fx 'Decompressed ${verificationMathlibPin.cacheEntries} file(s)' > /dev/null || { echo 'Incomplete dependency download. Use a fresh checkout.' >&2; exit 1; }
  recording=true
else
  recording=false
fi
digest=$(/usr/bin/python3 -I scripts/tree-digest.py --packages .lake/packages)
if "$recording"; then
  temp=$(mktemp .lake/publication-dependencies.XXXXXX)
  printf '%s\\n' "$digest" > "$temp"
  mv -- "$temp" "$receipt"
elif [ "$digest" != "$(cat "$receipt")" ]; then
  echo 'The acquired dependency tree changed. Use a fresh checkout.' >&2
  exit 1
fi
`;

export const publicationReplayScript = `#!/bin/sh
set -eu
CDPATH= cd "$(dirname "$0")/.."
case "$#:$*" in
  0:) mode=replay ;;
  1:--check-host) mode=probe ;;
  *) exit 2 ;;
esac
if [ "$mode" = replay ]; then
  /usr/bin/python3 -I scripts/check-package.py
  ./scripts/fetch-deps.sh --check
fi
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
if [ -n "\${PUBLICATION_BUILD_TMPFS:-}" ]; then
  set -- /usr/bin/python3 -I - "$PUBLICATION_BUILD_TMPFS" "$mode"
else
  scratch=$(mktemp -d "$XDG_RUNTIME_DIR/lean-publication-XXXXXXXX")
  trap 'rmdir -- "$scratch"' EXIT
  set -- /usr/bin/systemd-run --user --wait --pipe --quiet --collect --working-directory="$PWD" \\
    --property="TemporaryFileSystem=$scratch:size=${publicationScratchBytes},mode=0700" -- /usr/bin/python3 -I - "$scratch" "$mode"
fi
"$@" <<'PYTHON_REPLAY'
from pathlib import Path
import hashlib
import json
import os
import re
import sys
import subprocess
import tempfile
import time

root = Path.cwd()
scratch = Path(sys.argv[1]).resolve(strict=True)
capacity = os.statvfs(scratch)
if (not scratch.is_mount() or capacity.f_frsize * capacity.f_blocks != ${publicationScratchBytes}
        or scratch.stat().st_uid != os.getuid() or scratch.stat().st_mode & 0o077
        or subprocess.check_output(["/usr/bin/stat", "-f", "-c", "%T", str(scratch)]).strip() != b"tmpfs"):
    raise SystemExit("Provide a private 2 GiB tmpfs owned by the current user for the build.")
def confined(args, seconds, capture=False):
    # Enforce aggregate memory, task, and elapsed-time ceilings across every process in this phase.
    mib = 1024 ** 2
    memory = min(12 * 1024, (os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")) // (2 * mib)) * mib
    command = ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect",
               "--property=MemoryMax=" + str(memory), "--property=MemorySwapMax=0", "--property=TasksMax=${publicationTaskLimit}",
               "--property=RuntimeMaxSec=" + str(seconds), "--", "/usr/bin/bash", "-c",
               ${JSON.stringify(publicationLimitCheck)}, "publication-reader", str(memory), "${publicationTaskLimit}", *args]
    env = {"PATH": "/usr/bin:/bin", "LANG":"C", "XDG_RUNTIME_DIR": "/run/user/" + str(os.getuid())}
    if not capture:
        subprocess.run(command, check=True, timeout=seconds + 30, env=env)
        return
    # Measure subprocess output on the bounded scratch mount before allocating the reader's result.
    with tempfile.TemporaryFile(dir=scratch) as result:
        subprocess.run(command, check=True, timeout=seconds + 30, env=env, stdout=result)
        if result.tell() > 4 * mib:
            raise SystemExit("Proof-export output exceeds the declaration inventory limit")
        result.seek(0)
        return result.read(4 * mib)

if sys.argv[2] == "probe":
    with tempfile.TemporaryDirectory(dir=scratch) as work:
        confined(["/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--new-session",
                  "--die-with-parent", "--clearenv", "--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib",
                  "--ro-bind-try", "/lib64", "/lib64", "--bind", work, "/work", "--overlay-src", work,
                  "--tmp-overlay", "/packages", "--", "/usr/bin/touch", "/work/probe"], 10)
        if not Path(work, "probe").is_file():
            raise SystemExit("Replay scratch is unavailable inside Bubblewrap")
    sys.exit(0)

distribution = Path(subprocess.check_output(["/usr/bin/python3", "-I", "scripts/tree-digest.py", "--runtime"], text=True).removesuffix(chr(10)))
def module_header(path):
    # Only a module-system file (its first token is \`module\`) is compiled into split .olean parts.
    text = path.read_bytes().decode("utf-8", "replace")
    at = 0
    while True:
        while at < len(text) and text[at].isspace():
            at += 1
        if text.startswith("--", at):
            end = text.find(chr(10), at)
            if end == -1:
                return False
            at = end + 1
        elif text.startswith("/-", at):
            depth = 0
            while True:
                if text.startswith("/-", at):
                    depth += 1
                    at += 2
                elif text.startswith("-/", at):
                    depth -= 1
                    at += 2
                elif at >= len(text):
                    return False
                else:
                    at += 1
                if depth == 0:
                    break
        else:
            after = text[at + 6:at + 7]
            return text.startswith("module", at) and (after == "" or not (after.isalnum() or after in "_'!?."))

def file_digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(256 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()

pins = ${JSON.stringify(pin.files)}
for name, digest in pins.items():
    if file_digest(distribution / name) != digest:
        raise SystemExit("Expected the pinned Lean distribution: " + name)

# Bind only checked Lean input and Lake configuration. The checkout's Git metadata, user home,
# ambient environment and network are unavailable to project code. Each process starts a fresh namespace.
base = [
    "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
    "--new-session", "--die-with-parent", "--clearenv", "--proc", "/proc", "--dev", "/dev",
    "--tmpfs", "/tmp", "--dir", "/tmp/home", "--dir", "/work", "--chdir", "/work",
    "--ro-bind", str(distribution), "/lean",
]
for path in ["/lib", "/lib64", "/usr/lib", "/usr/bin/git"]:
    base.extend(["--ro-bind", path, path])
for key, value in {
    "PATH": "/lean/bin:/usr/bin", "HOME": "/tmp/home", "LANG": "C",
    "LEAN_NUM_THREADS": "1", "LEAN_STACK_SIZE_KB": "262144",
    "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0",
}.items():
    base.extend(["--setenv", key, value])
receipt = json.loads((root / "evidence/verification.json").read_text(encoding="utf-8"))
if receipt.get("status") != "passed" or receipt.get("format") != "coldharvest-publication-verification-v1":
    raise SystemExit("Expected the recorded passing verification")
entries = {}
for entry in receipt["files"]:
    name = entry["relativePath"]
    relative = Path(name)
    if relative.is_absolute() or ".." in relative.parts or name in entries:
        raise SystemExit("Invalid passing receipt file path")
    entries[name] = entry["artifact"]
modules = []
for line in (root / "${publicationManifest}").read_text(encoding="utf-8").splitlines():
    digest, _, name = line.partition("  ")
    if name in entries and entries[name]["sha256"] != digest:
        raise SystemExit("File differs from the passing receipt: " + name)
    if name.endswith(".lean") and not name.startswith("scripts/"):
        if name not in entries:
            raise SystemExit("Lean source missing from the passing receipt: " + name)
        modules.append(name[:-5].replace("/", "."))
    elif name not in {"lakefile.toml", "lake-manifest.json", "lean-toolchain", "TOOLCHAIN.json"}:
        continue
    if name not in entries:
        raise SystemExit("Configuration missing from the passing receipt: " + name)
    base.extend(["--ro-bind", str(root / name), "/work/" + name])
if any(not (root / name).is_file() or file_digest(root / name) != artifact["sha256"] for name, artifact in entries.items()):
    raise SystemExit("The checkout differs from the selected passing evidence")

packages = (root / ".lake/packages").resolve(strict=True)
dependencies = ${JSON.stringify(Object.fromEntries(verificationDependencies.map(({ name, rev }) => [name, rev])))}
for name, rev in dependencies.items():
    repo = packages / name
    actual = subprocess.check_output(["/usr/bin/git", "-C", str(repo), "rev-parse", "HEAD"], env={"PATH":"/usr/bin:/bin","GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG_GLOBAL":"/dev/null"}, text=True).strip()
    if rev != actual:
        raise SystemExit("Fetch the locked revision of " + name)
if file_digest(packages / "${verificationMathlibPin.cacheFile}") != "${verificationMathlibPin.cacheSha256}":
    raise SystemExit("Fetch the pinned compiled Mathlib cache")
${readFileSync(new URL('./mathlib-hashes.py', import.meta.url), 'utf8')}
libraries = ["/work/.lake/packages/" + name + "/.lake/build/lib/lean" for name in dependencies] + ["/work/.lake/build/lib/lean"]
with tempfile.TemporaryDirectory(dir=scratch, prefix="lean-publication-") as build, tempfile.TemporaryDirectory(dir=scratch) as empty:
    Path(build, "packages").mkdir()
    # Lake writes its administrative cache in the temporary overlay. Both phases consume the same
    # read-only compiled libraries. Missing imports require re-fetching the dependency cache.
    libraries_ro = []
    for name in dependencies:
        relative = name + "/.lake/build/lib"
        lib = packages / relative
        libraries_ro.extend(["--ro-bind", str(lib if lib.is_dir() else empty), "/work/.lake/packages/" + relative])
    with tempfile.TemporaryDirectory(dir=scratch) as metadata:
        libraries_ro.extend(mathlib_hash_mounts(packages, metadata))
        confined(base + [
            "--bind", build, "/work/.lake", "--overlay-src", str(packages), "--tmp-overlay", "/work/.lake/packages", *libraries_ro,
            "--", "/lean/bin/lake", "--no-ansi", "--no-cache", "--wfail", "build",
        ], 300)
    if not Path(build, "build/lib/lean/Verification.olean").is_file():
        raise SystemExit("Missing Verification.olean after build")
    compiled = Path(build, "build/lib/lean")
    if compiled.resolve() != compiled:
        raise SystemExit("The compiled library path must be a real directory")
    stems = [module.replace(".", "/") for module in modules]
    # The kernel checker reads every split part it finds; the audit's importer reads them only for a module-system file.
    split = {".olean.server", ".olean.private"}
    allowed_files = {stem + suffix + extra for stem in stems for suffix in ${JSON.stringify(verificationCompiledSuffixes)} for extra in ["", ".hash"] if suffix not in split or module_header(root / (stem + ".lean"))}
    allowed_dirs = {str(parent) for stem in stems for parent in Path(stem).parents}
    for file in compiled.rglob("*"):
        name = file.relative_to(compiled).as_posix()
        if file.is_symlink() or not ((file.is_dir() and name in allowed_dirs) or (file.is_file() and name in allowed_files)):
            raise SystemExit("Unexpected compiled module or file: " + name)
    replay = base + [
        "--ro-bind", build, "/work/.lake", "--ro-bind", str(packages), "/work/.lake/packages",
        "--ro-bind", str(root / "scripts/export-root.lean"), "/export-root.lean",
        "--ro-bind", "/usr/bin/bash", "/usr/bin/bash", "--ro-bind", "/usr/bin/sha256sum", "/usr/bin/sha256sum",
        "--setenv", "LEAN_PATH", ":".join(libraries), "--",
    ]
    statement = receipt["statement"]
    # The original audit is public evidence. Its digest and declaration inventory are checked
    # against the selected receipt. The separately measured export binds those observations to
    # the proof that the private publication checker checked again, including native reductions.
    log = (root / "evidence/build.log").read_bytes()
    if hashlib.sha256(log).hexdigest() != receipt["checker"]["build"]["log"]["sha256"]:
        raise SystemExit("The archived declaration report differs from the passing receipt")
    marker = bytes([10]) + b"Declaration types and transitive axioms:" + bytes([10])
    report = log.rpartition(marker)[2]
    if not report:
        raise SystemExit("Missing archived declaration report")
    audit = json.loads(report.split(b"stdout:" + bytes([10]), 1)[1].split(bytes([10]) + b"stderr:" + bytes([10]), 1)[0])
    if not set(modules).issubset(audit["modules"]) or not audit["hasRestatement"] or (audit["witnessRequired"] and not audit["witnessed"]):
        raise SystemExit("Missing module, restatement, or required witness")
    native = set()
    sites_by_module = {}
    for site in audit["nativeSites"]:
        if site["modul"] not in modules or site["line"] != site["endLine"] or not re.fullmatch(r".+\\._native\\.native_decide\\.ax_[0-9]+_[0-9]+", site["name"]):
            continue
        sites_by_module.setdefault(site["modul"], {}).setdefault(site["line"], []).append(site)
    token = "native_decide".encode("utf-16-le")
    for module, pending in sites_by_module.items():
        source = root / (module.replace(".", "/") + ".lean")
        # Lean records LF-delimited lines and UTF-16 columns, including in files with a UTF-8 BOM.
        with source.open(encoding="utf-8-sig", newline=chr(10)) as stream:
            for number, line in enumerate(stream, 1):
                sites = pending.pop(number, None)
                if sites:
                    encoded = line.removesuffix(chr(10)).encode("utf-16-le")
                    for site in sites:
                        if encoded[2*site["column"]:2*site["endColumn"]] == token:
                            native.add(site["name"])
                    if not pending:
                        break
    if native != set(receipt["checker"].get("nativeDecideAxioms", [])) or bool(native) != receipt["checker"]["usesNativeDecide"]:
        raise SystemExit("The recorded native evaluation sites differ from the passing check")
    actual = {}
    for declaration in audit["declarations"]:
        name = statement["declaration"] if declaration["role"] == "main" else declaration["declaration"]
        data = json.dumps(declaration["elaboratedType"], ensure_ascii=False, separators=(",",":")).encode()
        actual[name] = (declaration["role"], hashlib.sha256(data).hexdigest(), sorted(declaration["axioms"]))
        if declaration["role"] == "main":
            if declaration["elaboratedType"] != statement["elaboratedType"] or hashlib.sha256(data).hexdigest() != statement["typeSha256"]:
                raise SystemExit("The theorem displayed in the receipt differs from the archived declaration audit")
            if hashlib.sha256(declaration["typeRepresentation"].encode()).hexdigest() != receipt["typeRepresentationSha256"]:
                # A legacy approved statement is held to the table of its module-form conversion, which the receipt
                # then records next to the approved digest; the comparison stays exact.
                converted = receipt.get("moduleStatement") or {}
                if (hashlib.sha256(declaration["typeRepresentation"].encode()).hexdigest() != converted.get("typeRepresentationSha256")
                        or converted.get("approvedSourceSha256") != receipt["originalStatementSource"]["sha256"]
                        or converted.get("approvedTypeRepresentationSha256") != receipt["typeRepresentationSha256"]):
                    raise SystemExit("The main theorem differs from the approved exact type")
            if declaration.get("instanceElision") != receipt.get("instanceElision"):
                raise SystemExit("The instance elision record differs from the archived declaration audit")
    expected = {item["declaration"]: (item["role"], item["typeSha256"], sorted(item["axioms"])) for item in receipt["checker"]["declarations"]}
    if actual != expected or statement["declaration"] not in actual:
        raise SystemExit("The theorem type, declaration inventory or axiom record differs from the passing check")
    certificate = json.loads((root / "${proofCertificatePath}").read_bytes())
    if certificate["format"] != "coldharvest-proof-export-v1" or certificate["receiptSha256"] != file_digest(root / "evidence/verification.json"):
        raise SystemExit("The proof export certificate belongs to a different verification receipt")
    # Selection admits existing sources only through the pinned exact Mathlib import wrapper.
    origin = statement["origin"]
    main_file = origin["lead"]["file"] if origin["kind"] == "existing" else statement["relativePath"]
    declarations = receipt["checker"]["declarations"]
    helpers = [item["declaration"] for item in declarations if item["role"] != "main"]
    command = ["/lean/bin/lean", "--threads=2", "--run", "/export-root.lean", main_file[:-5].replace("/", "."),
               statement["declaration"], *sorted(modules), "--", *helpers]
    names = json.loads(confined(replay + command, 600, capture=True))
    if len(names) != len(helpers) + 1 or len(set(names)) != len(names) or any(not name or name.startswith("--") for name in names):
        raise SystemExit("Missing or ambiguous proof export declarations")
    rest = iter(names[1:])
    roots = [names[0] if item["role"] == "main" else next(rest) for item in declarations]
    fingerprint = confined(replay + ["/usr/bin/bash", "-c", ${JSON.stringify(proofExportCommand)}, "proof-export", *roots], 600, capture=True)
    if fingerprint != (certificate["exportSha256"] + "  -" + chr(10)).encode():
        raise SystemExit("The rebuilt Lean proof export differs from the private publication check")
    # One module per checker process: given several, leanchecker replays them at once, each over its own import.
    # The modules share one 60-minute limit.
    deadline = time.monotonic() + 3600
    for module in sorted(modules):
        remaining = int(deadline - time.monotonic())
        if remaining < 1:
            raise SystemExit("The Lean kernel replay exceeded its 60-minute limit")
        confined(replay + ["/lean/bin/leanchecker", module], remaining)
PYTHON_REPLAY
`;

export const publicationInventoryCheck = `#!/usr/bin/python3 -I
import hashlib
import os
import subprocess
from pathlib import Path

root = Path(__file__).resolve().parent.parent
manifest = "${publicationManifest}"
expected = {}
manifest_path = root / manifest
if manifest_path.is_symlink() or not manifest_path.is_file():
    raise SystemExit("Invalid publication manifest")
for line in manifest_path.read_text(encoding="utf-8").splitlines():
    digest, separator, name = line.partition("  ")
    if name == "./-":
        name = "-"
    if not separator or len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest) or name in expected:
        raise SystemExit("Invalid publication inventory")
    expected[name] = digest
# A checkout may have fetched dependency state. Git must never ship any of that state in the package.
if (root / ".lake").is_symlink():
    raise SystemExit("Unexpected .lake link")
committed = {}
if (root / ".git").exists():
    tracked = {}
    env = {"PATH":os.environ.get("PATH", os.defpath), "GIT_CONFIG_NOSYSTEM":"1", "GIT_CONFIG_GLOBAL":os.devnull, "GIT_NO_REPLACE_OBJECTS":"1"}
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=root, env=env)
    if git("show", "HEAD:" + manifest) != manifest_path.read_bytes():
        raise SystemExit("Publication manifest differs from the checked-out commit")
    algorithm = git("rev-parse", "--show-object-format").decode("ascii").strip()
    for entry in git("ls-tree", "-rz", "--full-tree", "HEAD").split(bytes([0])):
        if not entry:
            continue
        fields, name = os.fsdecode(entry).split(chr(9), 1)
        mode, kind, oid = fields.split(" ")
        if kind != "blob" or mode not in ("100644", "100755"):
            raise SystemExit("Unsupported committed Git entry: " + name)
        committed[name] = (mode, oid)
    if set(committed) != set(expected) | {manifest}:
        raise SystemExit("Committed files differ from the publication inventory")
    result = git("ls-files", "--stage", "-z")
    for record in result.split(bytes([0])):
        if not record:
            continue
        fields, name = os.fsdecode(record).split(chr(9), 1)
        mode, oid, stage = fields.split(" ")
        if mode not in ("100644", "100755") or stage != "0":
            raise SystemExit("Unsupported tracked Git entry: " + name)
        tracked[name] = (mode, oid)
    if tracked != committed:
        raise SystemExit("Tracked Git entries differ from the publication inventory")
seen = set()
def walk_error(error):
    raise error

for directory, dirs, files in os.walk(root, onerror=walk_error):
    parent = Path(directory)
    if parent == root:
        dirs[:] = [d for d in dirs if d not in (".git", ".lake")]
        files = [f for f in files if f != ".git"]
    if any((parent / d).is_symlink() for d in dirs):
        raise SystemExit("Unexpected directory link")
    for name in files:
        path = parent / name
        relative = path.relative_to(root).as_posix()
        if path.is_symlink() or not path.is_file():
            raise SystemExit("Unexpected publication file type")
        if relative != manifest and relative not in expected:
            raise SystemExit("Unexpected publication file: " + relative)
        with path.open("rb") as stream:
            stat = os.fstat(stream.fileno())
            if committed:
                blob = hashlib.new(algorithm)
                blob.update(b"blob " + str(stat.st_size).encode("ascii") + bytes([0]))
            hasher = hashlib.sha256()
            for chunk in iter(lambda: stream.read(256 * 1024), b""):
                hasher.update(chunk)
                if committed:
                    blob.update(chunk)
            actual = hasher.hexdigest()
        if relative != manifest and actual != expected[relative]:
            raise SystemExit("Changed publication file: " + relative)
        if committed and committed[relative] != ("100755" if stat.st_mode & 0o100 else "100644", blob.hexdigest()):
            raise SystemExit("Working file differs from the checked-out commit: " + relative)
        if relative != manifest:
            seen.add(relative)
if seen != set(expected):
    raise SystemExit("Missing publication files: " + ", ".join(sorted(set(expected) - seen)))
print("Publication inventory verified.")
`;

// With no destination the existing participant command uses Elan and the recorded selector.
// The clean Linux CI installs the approved distribution in a new directory and verifies its SHA-256.
export const publicationInstallScript = `#!/bin/sh
set -eu
CDPATH= cd "$(dirname "$0")/.."
if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo 'The publication reader requires Linux x86-64.' >&2
  exit 1
fi
if [ -L .lake ] || [ "$(cat lean-toolchain)" != 'leanprover/lean4:v${pin.version}' ]; then
  echo 'Use a fresh checkout with the checked Linux toolchain selector.' >&2
  exit 1
fi
mkdir -p .lake
record_runtime() {
  record=$(mktemp .lake/publication-runtime.XXXXXX)
  printf '%s\\n%s\\n' "$2" "$1" > "$record"
  mv -T -- "$record" .lake/publication-runtime.sha256
}
if [ "$#" -eq 0 ]; then
  command -v elan >/dev/null || { echo 'Install Elan before running this script.' >&2; exit 1; }
  elan toolchain install "$(cat lean-toolchain)"
  lake=$(ELAN_TOOLCHAIN="$(cat lean-toolchain)" elan which lake)
  location=$(realpath -e -- "$(dirname "$(dirname "$lake")")")
  checksum=$(/usr/bin/python3 -I scripts/tree-digest.py --lean "$location")
  # Complete tree measured after unpacking the checksum-verified release under the normal 022 umask.
  if [ "$checksum" != '2040c37a486421acd097327431cfa57d950cf5c40ed6de251b96404b48c1ce4e' ]; then
    echo 'The Elan installation differs from the pinned Linux release. Run install-lean.sh with a new destination.' >&2
    exit 1
  fi
  record_runtime "$location" "$checksum"
  exit 0
fi
if [ "$#" -ne 1 ]; then
  echo 'Expected a new destination and the checked Linux toolchain selector.' >&2
  exit 1
fi
archive=$(mktemp)
trap 'rm -f -- "$archive"' EXIT
curl --fail --location --proto '=https' --proto-redir '=https' --output "$archive" '${pin.asset.url}'
printf '%s  %s\\n' '${pin.asset.sha256}' "$archive" | sha256sum --check --status
mkdir -- "$1"
tar --zstd --extract --file="$archive" --strip-components=1 --directory="$1"
location=$(realpath -e -- "$1")
checksum=$(/usr/bin/python3 -I scripts/tree-digest.py --lean "$location")
record_runtime "$location" "$checksum"
`;

export const publicationReproductionCommands = `\`\`\`sh
./scripts/replay-lean.sh --check-host
/usr/bin/python3 -I scripts/check-package.py
toolchain_dir=$(mktemp -d)/lean
./scripts/install-lean.sh "$toolchain_dir"
./scripts/fetch-deps.sh
./scripts/replay-lean.sh
\`\`\``;

export const publicationReproductionGuide = `# Reproduce the checked proof

Use a fresh checkout on Linux x86-64 with Git, Bash, Python 3, a systemd user manager with delegated cgroup v2 memory and task controllers, /usr/bin/bwrap version 0.11 or later with unprivileged user namespaces and overlay support, curl, GNU tar, zstd and sha256sum. Run from the repository root. Choose a new directory outside the checkout for Lean.

${publicationReproductionCommands}

The reader normally obtains its project-output mount from the systemd user manager with TemporaryFileSystem. The host check exercises the actual scratch mount, cgroup limits and Bubblewrap overlay before downloads. If your systemd user manager cannot mount temporary filesystems, an administrator can provide a dedicated 2 GiB tmpfs owned by your user with mode 0700. Set PUBLICATION_BUILD_TMPFS to its mount point and repeat the host check. Use an idle mount for each replay. With no destination, the installer uses Elan. On Linux x86-64 it reuses the selected installation after checking its entire tree against the release fingerprint. If Elan installed different bytes or modes, use the explicit destination in the example. The install step verifies the Lean release archive by SHA-256 and records the full extracted runtime digest in this checkout. Replays compare both the runtime and dependency tree to those local acquisition receipts. The dependency step fetches into an empty package directory from an empty acquisition project seeded with the client’s fixed Lean configuration and [dependency revisions](lake-manifest.json), passes configured HTTP proxies and CA paths to the download tools, checks the complete cache download and records its local checksum. Replays verify that checksum. Keep the checkout and its local receipt under your control. Start with a fresh checkout to replace an interrupted or edited cache. The replay checks the [complete publication inventory](PACKAGE_SHA256SUMS), builds the project with warnings treated as errors, and checks the project bytes against the selected passing receipt. The [passing receipt](evidence/verification.json) names each declaration and its expected axioms. ColdHarvest privately checked the approved type, witness and native evaluations on a fresh build before measuring its proof export. The reader checks the archived declaration report, resolves the main theorem in its recorded module, and uses the pinned upstream leanexport to export the checked declarations with their transitive types and proofs. It compares the streamed SHA-256 with the [publication certificate](evidence/proof-export.json), then runs the pinned Lean kernel checker on each project module in turn, which re-checks each project declaration over the pinned dependency build. Start from the publication commit you intend to verify. The certificate records what ColdHarvest observed at publication; it is not a signature. The reader gives project Lake build outputs a private 2 GiB filesystem. Its directory metadata and bounded result capture share that mount. The publisher can reuse the original passing verification. When it rebuilds locally, it reserves 8 MiB for that overhead. Bubblewrap confines the build and the separate kernel replay to offline namespaces with the pinned toolchain and checked sources mounted read-only. The compiled dependency libraries stay read-only in both phases. Dependency bookkeeping and process temporary files use separate memory-backed filesystems outside the project-output quota. Their memory counts toward the phase limit. Each phase runs in a systemd scope limited to 64 tasks, zero swap and the smaller of 12 GiB or half of physical memory. The build has a 5-minute limit, theorem lookup and export each have a 10-minute limit, and kernel replay has a 60-minute limit.

The [original passing receipt](evidence/verification.json) records the approved statement, toolchain and declaration audit. The [original build log](evidence/build.log) contains the historical compiled-tree digest. See the [verification report](VERIFICATION_REPORT.md) and [provenance](PROVENANCE.md) for the scope and trust assumptions.
`;
