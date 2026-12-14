"""Read-only Lake hash metadata for the pinned Mathlib binary cache."""
import hashlib
from pathlib import Path


# These seven cache records lost leading zeroes. Each full Lake hash was recomputed
# from the pinned artifact and matched its module trace. Bind only metadata for
# these exact artifact bytes. Acquired packages and compiled libraries stay read-only.
_SHORT_CACHE_HASHES = (
    ("Mathlib/Analysis/Complex/UpperHalfPlane/Manifold.ir", "0516172364145211",
     "9bca2de8cf2394c4ebce8ee6551e4772ec84b9dc9818427238d9758c1e98721d"),
    ("Mathlib/CategoryTheory/Limits/Constructions/Equalizers.ir.sig", "0764610314295490",
     "5d30ceddf3898d82d8bfb00986e0f0dc595896a5c8bf9cdbf97dfbcc1a0e6489"),
    ("Mathlib/CategoryTheory/Monoidal/Rigid/Braided.olean.server", "0182803112570500",
     "b514ba3bd97bb731f3e58839eca67f2aa97ce3d0fcc6af962a49353545685a8a"),
    ("Mathlib/CategoryTheory/SmallObject/TransfiniteCompositionLifting.ir", "0193462397056109",
     "793b5e4672a51dce480889ad536f7ac49b640e1a13f244253cb9a6989ae0566c"),
    ("Mathlib/Data/List/Find.olean.private", "0195716609731108",
     "66a8ebfc5180c7d19e20b9340deb1811ca0c0aa4c0ac42fbb74a4296b6f87909"),
    ("Mathlib/Data/Set/Opposite.olean.private", "0202189694898125",
     "9a3ca65fd43d3f803923ecdb1db47e2b338aa2eeb1ebff7f57db6e5f59be48aa"),
    ("Mathlib/Topology/Algebra/Module/Equiv/Pi.olean.private", "0052969465956927",
     "d458ed1bfd706c47e1de7b4d227c73f7d93aa395266e29461d98b6306a170d34"),
)


def mathlib_hash_mounts(packages, scratch):
    packages = Path(packages).resolve(strict=True)
    library = Path("mathlib/.lake/build/lib/lean")
    mounts = []
    for module, canonical, sha256 in _SHORT_CACHE_HASHES:
        artifact = packages / library / module
        sidecar = artifact.with_name(artifact.name + ".hash")
        short = canonical.lstrip("0").encode("ascii")
        if not sidecar.exists():
            continue
        if sidecar.resolve(strict=True) != sidecar or not sidecar.is_file():
            raise ValueError("Unexpected Mathlib hash file: " + module)
        if sidecar.stat().st_size != len(short) or sidecar.read_bytes() != short:
            continue
        if artifact.resolve(strict=True) != artifact or not artifact.is_file():
            raise ValueError("Unexpected Mathlib artifact: " + module)
        digest = hashlib.sha256()
        with artifact.open("rb") as stream:
            for chunk in iter(lambda: stream.read(256 * 1024), b""):
                digest.update(chunk)
        if digest.hexdigest() != sha256:
            raise ValueError("Compiled Mathlib artifact differs from its pinned cache: " + module)
        replacement = Path(scratch) / (canonical + ".hash")
        with replacement.open("xb") as stream:
            stream.write(canonical.encode("ascii"))
        mounts.extend(["--ro-bind", str(replacement), "/work/.lake/packages/" + str(sidecar.relative_to(packages))])
    return mounts
