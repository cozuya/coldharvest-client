"""Run the isolated publication build on its quota mount and retain the exact compiled library."""
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import tempfile


def main():
    mount, size, reserve, project, packages, *command = sys.argv[1:]
    mount = Path(mount).resolve(strict=True)
    capacity = os.statvfs(mount)
    if (not mount.is_mount() or mount.stat().st_uid != os.getuid()
            or stat.S_IMODE(mount.stat().st_mode) != 0o700
            or capacity.f_frsize * capacity.f_blocks != int(size)
            or subprocess.check_output(['/usr/bin/stat', '-f', '-c', '%T', mount]).strip() != b'tmpfs'):
        sys.exit('Provide a dedicated private publication tmpfs of the configured size.')

    with tempfile.TemporaryDirectory(dir=mount) as temporary:
        root = Path(temporary)
        with (root / 'reader-overhead').open('xb') as reserved:
            os.posix_fallocate(reserved.fileno(), 0, int(reserve))
        lake = root / 'lake'
        (lake / 'packages').mkdir(parents=True)
        # Bubblewrap binds this cwd as /work/.lake. The host destination is never writable by Lake.
        helper = runpy.run_path(str(Path(__file__).with_name("mathlib-hashes.py")))
        # Insert mounts after bwrap has mounted the read-only libraries and before Lake's argv.
        boundary = command.index("--")
        command[boundary:boundary] = helper["mathlib_hash_mounts"](packages, root)
        result = subprocess.run(command, cwd=lake, stdin=subprocess.DEVNULL)
        if result.returncode:
            return result.returncode if result.returncode > 0 else 128 - result.returncode
        compiled = lake / 'build/lib/lean'
        if compiled.resolve(strict=True) != compiled or not compiled.is_dir():
            sys.exit('The publication build produced an invalid compiled library.')
        check_compiled_library(compiled, int(size) - int(reserve))
        destination = Path(project) / '.lake/build/lib'
        destination.mkdir(parents=True, exist_ok=False)
        subprocess.run(['/usr/bin/cp', '-a', '--sparse=always', '--', compiled, destination], check=True)
    return 0


def check_compiled_library(compiled, limit):
    # Subsequent hashing reads logical contents. A tmpfs quota bounds allocated blocks.
    remaining = limit
    for directory, directories, files in os.walk(compiled, onerror=reraise):
        for name in directories + files:
            info = (Path(directory) / name).lstat()
            if stat.S_ISREG(info.st_mode):
                remaining -= info.st_size
                if remaining < 0:
                    sys.exit('The compiled library exceeds the publication build size limit.')
            elif not stat.S_ISDIR(info.st_mode):
                sys.exit('Unexpected compiled library entry.')


def reraise(error):
    raise error


if __name__ == '__main__':
    sys.exit(main())
