"""Run one diagnostic inside the native shell's existing Linux sandbox."""
import ctypes
import fcntl
import json
import os
from pathlib import Path
import resource
import signal
import stat
import subprocess
import sys
import time

STOP = 125


def usage(root):
    """Bound the admission walk. An incomplete inventory cannot promise space."""
    total = 0
    entries = 0
    deadline = time.monotonic() + 2

    def fail(error):
        if not isinstance(error, FileNotFoundError):
            raise error

    for _, dirs, files, directory in os.fwalk(root, onerror=fail, follow_symlinks=False):
        entries += len(files) + len(dirs)
        if entries > 8192 or time.monotonic() > deadline:
            raise ValueError("workspace inventory exceeded the guard's scan budget")
        for name in files:
            try:
                info = os.stat(name, dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if stat.S_ISREG(info.st_mode):
                total += info.st_size
    return total


def target_size(root, parts):
    # Pin each parent without following links. Diagnostic output stays relative to the workspace.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(root, flags)
    try:
        for name in parts[:-1]:
            try:
                child = os.open(name, flags, dir_fd=directory)
            except FileNotFoundError:
                return 0
            os.close(directory)
            directory = child
        try:
            info = os.stat(parts[-1], dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            return 0
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("diagnostic output must be a regular file")
        return info.st_size
    finally:
        os.close(directory)


def children():
    # This single-threaded subreaper only enumerates its own spawned/adopted children.
    return Path('/proc/thread-self/children').read_text().split()


def stop_children():
    deadline = time.monotonic() + 2
    while True:
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        for pid in children():
            try:
                # We are the sole waiter. A direct child's PID cannot be reused before it is reaped.
                os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
        if time.monotonic() >= deadline:
            raise RuntimeError("child cleanup could not be confirmed")
        time.sleep(.01)


def measure(config):
    research = usage(config['workspace'])
    runtime = usage(config['runtime']) if config.get('runtime') else 0
    return (research + runtime, research + (runtime if config['sharedRuntime'] else 0), runtime)


def request_terminal(config, reason):
    # Empty control files cannot redirect writes through links (exclusive create).
    try:
        with open(config['stopFile'] + ('.limit' if reason == 'hard_limit' else ''), 'xb'):
            pass
    except FileExistsError:
        pass


def run(config, output, command):
    while output.startswith('./'):
        output = output[2:]
    parts = output.split('/')
    if not all(name not in ('', '.', '..') for name in parts) or len(parts) > 32 or len(os.fsencode(output)) > 4096:
        raise ValueError("OUTPUT must be a workspace-relative file")
    root = config['workspace']
    initial = target_size(root, parts)
    baseline = measure(config)
    caps = (config['pinned'], config['workspaceAllowance'], config.get('runtimeAllowance'))
    available = min(cap - used for cap, used in zip(caps, baseline) if cap is not None)
    if available < 2:
        raise ValueError("no diagnostic headroom remains; checkpoint or submit")
    # RLIMIT_FSIZE applies to every file the child opens, including new spill files.
    bound = 3 * available // 4
    for inherited in resource.getrlimit(resource.RLIMIT_FSIZE):
        if inherited != resource.RLIM_INFINITY:
            bound = min(bound, inherited)
    if initial >= bound:
        raise ValueError("diagnostic output is already at its file-size allowance")
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError("the native sandbox does not support diagnostic child cleanup")
    children()
    interrupted = 0

    def cancel(signum, _frame):
        nonlocal interrupted
        interrupted = signum

    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sig, cancel)

    def limit_child():
        resource.setrlimit(resource.RLIMIT_FSIZE, (bound, bound))

    def pressure():
        try:
            measured = measure(config)
        except (OSError, ValueError):
            return 'scratch inventory could not establish remaining headroom'
        for actual, cap in zip(measured, caps):
            if cap is not None and actual > cap:
                request_terminal(config, 'hard_limit')
                return 'the hard scratch allowance was crossed'
        for actual, start, cap in zip(measured, baseline, caps):
            if cap is not None and actual > start and 4 * (actual - start) >= 3 * (cap - start):
                return 'aggregate scratch growth reached the diagnostic allowance'
        return None

    observed = initial
    cause = None
    next_walk = time.monotonic() + .2
    try:
        process = subprocess.Popen(command, preexec_fn=limit_child)
    except FileNotFoundError:
        print("ColdHarvest could not start the requested diagnostic command.", file=sys.stderr)
        return 127
    try:
        while process.poll() is None and not interrupted:
            try:
                observed = target_size(root, parts)
            except (OSError, ValueError):
                cause = 'the declared output could no longer be measured'
                break
            if observed >= bound:
                break
            if time.monotonic() >= next_walk:
                cause = pressure()
                if cause:
                    break
                next_walk = time.monotonic() + .2
            time.sleep(.04)
    finally:
        try:
            stop_children()
        except (OSError, RuntimeError):
            request_terminal(config, 'cleanup_unconfirmed')
            raise
    if interrupted:
        return 128 + interrupted
    try:
        observed = max(observed, target_size(root, parts))
    except (OSError, ValueError):
        cause = 'the declared output could no longer be measured'
    cause = pressure() or cause
    if observed >= bound or cause or process.returncode == -signal.SIGXFSZ:
        print(f"ColdHarvest stopped the diagnostic. Declared output {json.dumps(output, ensure_ascii=True)}, "
              f"{observed:,} bytes (file allowance {bound:,} bytes). "
              f"{cause + '. ' if cause else ''}Checkpoint, clean up, or submit within this solve.", file=sys.stderr)
        return STOP
    return process.returncode if process.returncode >= 0 else 128 - process.returncode


if __name__ == '__main__':
    if len(sys.argv) < 4 or sys.argv[2] != '--':
        sys.exit('Usage: diagnostic.py OUTPUT -- COMMAND [ARG ...]')
    try:
        with Path(__file__).with_name('diagnostic.json').open() as config_file:
            # All command sandboxes for this solve see the same read-only configuration inode.
            try:
                fcntl.flock(config_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError("a guarded diagnostic is already running in this solve")
            code = run(json.load(config_file), sys.argv[1], sys.argv[3:])
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"ColdHarvest diagnostic guard unavailable: {error}. Checkpoint or use bounded output.", file=sys.stderr)
        code = 126
    sys.exit(code)
