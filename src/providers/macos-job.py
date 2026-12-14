"""Own one native solve in a temporary user launchd job on Apple silicon.

The native provider keeps its inherited streams and environment. Command groups can
detach, but they inherit the job's resource coalition. The outer process checks the
kernel count before declaring cleanup complete. The job also watches for loss of
the outer process, including sudden loss of the client and its supervisor.
"""
import ctypes
import errno
import json
import os
from pathlib import Path
import plistlib
import re
import resource
import select
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import uuid


LAUNCHCTL = '/bin/launchctl'
MEMORY_LIMIT = -65536
DISK_FREE = -65537
DISK_GROWTH = -65538
DISK_STATUS = {DISK_FREE: b'V', DISK_GROWTH: b'G'}
# Worker-stage failures share the status channel with exit codes, but use values
# outside the range of a subprocess return code.
JOB_STAGE_STATUS = {'footprint sampling': -65539, 'disk sampling': -65540, 'exit reporting': -65541}
JOB_STATUS_STAGE = {code: stage for stage, code in JOB_STAGE_STATUS.items()}
JOB_ERRORS = (OSError, ValueError, RuntimeError, EOFError, subprocess.SubprocessError)


def report_job_failure(stage):
    # Only fixed diagnostic text. Exceptions can contain private paths or arguments.
    print('ColdHarvest macOS solve job failed during ' + stage + '.', file=sys.stderr, flush=True)

def report_control_failure(stage):
    # fd 3 belongs to the supervisor, never the native child. Preserve the
    # infrastructure outcome even if the child left stderr mid-line.
    try:
        os.write(3, b'E')
    except OSError:
        pass
    report_job_failure(stage)


lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
word = ctypes.c_uint64
# Resolve the required Darwin interfaces before admitting any provider process.
# Python's defaults narrow untyped numeric arguments to C int.
lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, word, ctypes.c_void_p, ctypes.c_int]
lib.proc_listallpids.argtypes = [ctypes.c_void_p, ctypes.c_int]
lib.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
lib.coalition_info_resource_usage.argtypes = [word, ctypes.c_void_p, ctypes.c_size_t]
lib.proc_signal_with_audittoken.argtypes = [ctypes.c_void_p, ctypes.c_int]
stopping = False


def stop(*_):
    global stopping
    stopping = True


def pidinfo(pid, flavor, size):
    buf = ctypes.create_string_buffer(size)
    if lib.proc_pidinfo(pid, flavor, word(0), buf, size) != size:
        raise OSError(ctypes.get_errno(), 'process identity unavailable')
    return buf.raw


def coalition(pid):
    # XNU proc_pidcoalitioninfo (flavor 20), first member is the resource coalition.
    return struct.unpack_from('=Q', pidinfo(pid, 20, 40))[0]


def members(cid):
    counts = (word * 2)()
    if lib.coalition_info_resource_usage(word(cid), counts, ctypes.sizeof(counts)) != 0:
        if ctypes.get_errno() == errno.ESRCH:
            return 0
        raise OSError(ctypes.get_errno(), 'coalition accounting unavailable')
    if counts[0] < counts[1]:
        raise RuntimeError('invalid coalition accounting')
    return counts[0] - counts[1]


def sample_footprint(cid):
    # rusage_info_v0 includes the kernel's physical footprint ledger, which also
    # charges compressed pages. The UUID occupies its first two 64-bit words.
    # Returns (members measured, their total footprint, whether every member found
    # was readable). An incomplete total is still a lower bound: membership of a
    # resource coalition is fixed for a process's life.
    size = lib.proc_listallpids(None, 0)
    if size <= 0:
        raise RuntimeError('process inventory unavailable')
    pids = (ctypes.c_int * (size + 64))()
    count = lib.proc_listallpids(pids, ctypes.sizeof(pids))
    if not 0 < count < len(pids):
        raise RuntimeError('incomplete process inventory')
    total = 0
    measured = 0
    complete = True
    for pid in pids[:count]:
        if pid <= 1:
            continue
        try:
            belonging = coalition(pid) == cid
        except OSError:
            continue
        if not belonging:
            continue
        try:
            usage = (word * 12)()
            if lib.proc_pid_rusage(pid, 0, usage) != 0:  # RUSAGE_INFO_V0
                raise OSError(ctypes.get_errno(), 'process footprint unavailable')
            if coalition(pid) == cid:
                total += usage[9]
                measured += 1
        except OSError:
            try:
                still_belonging = coalition(pid) == cid
            except OSError:
                still_belonging = False
            if still_belonging:
                complete = False
    return measured, total, complete


# A sample is complete only when every member the coalition counts was read.
# Lean and lake start and reap short-lived processes: one that is exiting is
# still counted for a moment while its footprint can no longer be read. Each
# tick reads within one consistency window, backing off between reads; a tick
# with no complete sample is unknown, and the job fails only when no tick has had
# a complete sample for UNKNOWN_SECONDS_ALLOWED. The window stays one tick long
# so the disk guard keeps its cadence.
SAMPLE_WINDOW = .15
SAMPLE_PAUSES = (.005, .01, .02)
UNKNOWN_SECONDS_ALLOWED = 3


class IncompleteSample(RuntimeError):
    def __init__(self):
        super().__init__('incomplete verification memory sample')


def member_count(cid):
    try:
        return members(cid)
    except (OSError, RuntimeError):
        return None  # Unknown: no sample can be complete, but the readable members still count.


def footprint_scan(cid):
    try:
        return sample_footprint(cid)
    except (OSError, RuntimeError):
        return None


def coalition_footprint(cid, child=None, limit=None):
    # A missing member cannot be interpreted as zero footprint. Retry a sample
    # across concurrent forks and exits; report it incomplete if membership stays unstable.
    # The members read are a lower bound. A scan sums readings taken moments
    # apart, so an over-limit scan is confirmed by an immediate second scan; two
    # in a row are an overrun, complete or not, before any exit check can discard it.
    deadline = time.monotonic() + SAMPLE_WINDOW
    reads = 0
    while time.monotonic() < deadline:
        # A finishing child can still be counted while its task has no
        # readable footprint. Reap it before treating a mismatch as failure.
        if child is not None and child.poll() is not None:
            return None
        expected = member_count(cid)
        scan = footprint_scan(cid)
        if scan is not None and limit is not None and scan[1] > limit:
            scan = footprint_scan(cid)
            if scan is not None and scan[1] > limit:
                return scan[1]
            # Unconfirmed: the confirming scan is an ordinary reading, complete or not.
        if scan is not None:
            measured, total, complete = scan
            if complete and expected is not None and measured == expected == member_count(cid):
                return total
        time.sleep(SAMPLE_PAUSES[min(reads, len(SAMPLE_PAUSES) - 1)])
        reads += 1
    if child is not None and child.poll() is not None:
        return None
    raise IncompleteSample()


def watch_footprint(cid, child, limit, unknown_since):
    # One sampling tick: (footprint, or None if unknown this tick; when the current unknown stretch began, or None).
    started = time.monotonic()
    try:
        return coalition_footprint(cid, child, limit), None
    except IncompleteSample:
        since = started if unknown_since is None else unknown_since
        if time.monotonic() - since >= UNKNOWN_SECONDS_ALLOWED:
            raise
        return None, since


def watch_volumes(guard, descriptors):
    for directory in guard['directories']:
        descriptors.append(os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW))
    return [volume_available(fd) for fd in descriptors]


def volume_available(fd):
    stats = os.fstatvfs(fd)
    return stats.f_bavail * stats.f_frsize


def check_volumes(guard, descriptors, baseline):
    for fd, initial in zip(descriptors, baseline):
        available = volume_available(fd)
        if available < guard['minFreeBytes']:
            return DISK_FREE
        if initial - available > guard['maxGrowthBytes']:
            return DISK_GROWTH
    return None


def drain(cid, until, keep_self=False, leader=None):
    if not cid or (cid == coalition(os.getpid())) != keep_self:
        raise RuntimeError('unexpected coalition')
    graceful_until = time.monotonic() + 0.8
    notified = set()
    while members(cid) > int(keep_self):
        if time.monotonic() >= until:
            raise RuntimeError('could not confirm solve teardown')
        size = lib.proc_listallpids(None, 0)
        if size <= 0:
            raise OSError('process inventory unavailable')
        pids = (ctypes.c_int * (size + 64))()
        count = lib.proc_listallpids(pids, ctypes.sizeof(pids))
        for pid in pids[:max(0, count)]:
            if pid <= 1 or pid == os.getpid() or (pid == leader and members(cid) > 1):
                continue
            try:
                if coalition(pid) != cid:
                    continue
                # PROC_PIDUNIQIDENTIFIERINFO binds this PID to its incarnation. Read
                # membership again after the version, then signal with the audit token
                # so a recycled PID can never target another user's process or job.
                version = struct.unpack_from('=I', pidinfo(pid, 17, 56), 32)[0]
                if coalition(pid) != cid:
                    continue
                token = (ctypes.c_uint32 * 8)()
                token[5], token[7] = pid, version
                if time.monotonic() < graceful_until:
                    if (pid, version) not in notified and lib.proc_signal_with_audittoken(token, signal.SIGTERM) == 0:
                        notified.add((pid, version))
                else:
                    lib.proc_signal_with_audittoken(token, signal.SIGKILL)
            except OSError:
                continue
        time.sleep(.02)


def launchctl(*args, timeout=4):
    return subprocess.run([LAUNCHCTL, *args], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)


def remove(target, until):
    # A one-shot worker normally unloads itself when its descendants exit.
    def remaining():
        return max(.01, until - time.monotonic())
    def loaded():
        code = launchctl('print', target, timeout=remaining()).returncode
        if code == 113:  # launchctl's service-not-found status
            return False
        if code:
            raise RuntimeError('solve job lookup unavailable')
        return True
    if loaded():
        result = launchctl('bootout', target, timeout=remaining())
        if result.returncode and loaded():
            raise RuntimeError('could not unload solve job')


def peer(sock):
    # Darwin SOL_LOCAL / LOCAL_PEERPID checks the connected endpoint in the kernel.
    return sock.getsockopt(0, 2)


def cancelled():
    return stopping or bool(select.select([4], [], [], 0)[0])


def receive(sock, size, interruptible=False):
    parts = bytearray()
    deadline = time.monotonic() + 5
    while len(parts) < size:
        if interruptible:
            ready = select.select([4, sock], [], [], .05)[0]
            if 4 in ready or stopping or time.monotonic() >= deadline:
                raise RuntimeError('solve handshake interrupted')
            if sock not in ready:
                continue
        part = sock.recv(size - len(parts))
        if not part:
            raise EOFError('solve controller disconnected')
        parts.extend(part)
    return bytes(parts)


def send_startup(sock, payload):
    # Send the streams once with the first byte. A worker that stops reading
    # must not consume the controller's teardown window while the socket is full.
    pending = memoryview(b'F' + struct.pack('!I', len(payload)) + payload)
    send_streams = True
    deadline = time.monotonic() + 5
    timeout = sock.gettimeout()
    sock.setblocking(False)
    try:
        while pending:
            readable, writable, _ = select.select([4], [sock], [], .05)
            if readable or stopping or time.monotonic() >= deadline:
                raise RuntimeError('solve startup handoff interrupted')
            if not writable:
                continue
            try:
                if send_streams:
                    count = socket.send_fds(sock, [pending], [0, 1, 2])
                else:
                    count = sock.send(pending)
            except BlockingIOError:
                continue
            if not count:
                raise EOFError('solve worker disconnected')
            send_streams = False
            pending = pending[count:]
    finally:
        sock.settimeout(timeout)


def job(address, target, parent):
    os.umask(0o077)
    isolated = None
    volumes = []
    control = socket.socket(socket.AF_UNIX)
    started = False
    stage = 'admission'
    try:
        control.settimeout(5)
        control.connect(address)
        if peer(control) != int(parent):
            raise RuntimeError('unexpected controller')
        own = coalition(os.getpid())
        if not own or own == coalition(int(parent)) or members(own) != 1:
            raise RuntimeError('launchd did not create an isolated solve job')
        isolated = own
        control.sendall(b'R')
        data, streams, _, _ = socket.recv_fds(control, 1, 3)
        if data != b'F' or len(streams) != 3:
            raise RuntimeError('native streams unavailable')
        length = struct.unpack('!I', receive(control, 4))[0]
        if length > 4 * 1024 * 1024:
            raise ValueError('launch arguments exceed their bound')
        args, env, cwd, memory = json.loads(receive(control, length))
        if stopping:
            return
        if memory:
            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
            soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
            ceiling = 2 * 1024**3
            resource.setrlimit(resource.RLIMIT_FSIZE, (
                min(ceiling, soft) if soft >= 0 else ceiling,
                min(ceiling, hard) if hard >= 0 else ceiling,
            ))
            coalition_footprint(own)
        disk = memory.get('disk') if memory else None
        if disk:
            baseline = watch_volumes(disk, volumes)
            disk_stop = check_volumes(disk, volumes, baseline)
            if disk_stop is not None:
                control.sendall(DISK_STATUS[disk_stop])
                return
        try:
            child = subprocess.Popen(args, env=env, cwd=cwd, stdin=streams[0], stdout=streams[1],
                                     stderr=streams[2], close_fds=True)
        except FileNotFoundError:
            control.sendall(b'M')
            return
        finally:
            for fd in streams:
                os.close(fd)
        control.sendall(b'P')
        started = True
        stage = 'exit reporting'
        unknown_since = None
        while child.poll() is None:
            sampled_at = time.monotonic()
            stage = 'footprint sampling'
            footprint = None
            if memory:
                footprint, unknown_since = watch_footprint(own, child, memory['maxBytes'], unknown_since)
            if disk:
                stage = 'disk sampling'
                disk_stop = check_volumes(disk, volumes, baseline)
                if disk_stop is not None:
                    control.sendall(struct.pack('!i', disk_stop))
                    return
            stage = 'exit reporting'
            if child.returncode is not None:
                break
            if footprint is not None and footprint > memory['maxBytes']:
                # A subprocess return code cannot collide with this control message.
                control.sendall(struct.pack('!i', MEMORY_LIMIT))
                return
            interval = memory['intervalMs'] / 1000 if memory else .25
            wait = max(0, interval - (time.monotonic() - sampled_at))
            if stopping or select.select([control], [], [], wait)[0]:
                break
        if disk:
            stage = 'disk sampling'
            disk_stop = check_volumes(disk, volumes, baseline)
            if disk_stop is not None:
                control.sendall(struct.pack('!i', disk_stop))
                return
        stage = 'exit reporting'
        if child.returncode is not None:
            control.sendall(struct.pack('!i', child.returncode))
    except JOB_ERRORS:
        # The worker unloads itself in finally, so its exception would otherwise
        # disappear and the supervisor would observe only EOF after a full report.
        try:
            control.sendall(struct.pack('!i', JOB_STAGE_STATUS[stage]) if started else b'E')
        except OSError:
            pass  # No connected supervisor remains to receive a report.
    finally:
        try:
            control.close()
        except OSError:
            pass  # Still drain the isolated job if closing the socket fails.
        for fd in volumes:
            os.close(fd)
        if isolated is not None:
            while True:
                try:
                    drain(isolated, time.monotonic() + 3, keep_self=True)
                    break
                except (OSError, RuntimeError):
                    # This job may be the sole remaining owner after client loss.
                    time.sleep(1)
        os.execv(LAUNCHCTL, [LAUNCHCTL, 'bootout', target])


def await_empty(cid, leader, until):
    # Normally the worker handles even detached children after controller EOF.
    # Fall back independently if the worker is stalled or was lost.
    worker_until = min(until, time.monotonic() + 1.4)
    while members(cid):
        if time.monotonic() >= worker_until:
            drain(cid, until, leader=leader)
            return
        time.sleep(.02)


def boot_session():
    return subprocess.check_output(['/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid'], timeout=2).decode().strip()


def settled(owner_path):
    # Read-only recovery. A label alone cannot establish that detached work stopped.
    with open(owner_path) as source:
        owner = json.load(source)
    return owner['boot'] != boot_session() or members(owner['coalition']) == 0


def publish_owner(owner_path, identity):
    staged = owner_path + '.tmp'
    with open(staged, 'x') as owner:
        json.dump(identity, owner)
        owner.flush()
        os.fsync(owner.fileno())
    try:
        os.link(staged, owner_path)  # Never replace a prior job's unresolved binding.
    finally:
        os.unlink(staged)


def supervise(receipt, grant, recovery_grant, memory, binary, args):
    os.umask(0o077)
    label = 'org.coldharvest.solve.' + str(uuid.uuid4())
    aqua = launchctl('managername').stdout.strip() == b'Aqua'
    domain = ('gui/' if aqua else 'user/') + str(os.getuid())
    target = domain + '/' + label
    own = coalition(os.getpid())
    cid = None
    owner_path = (grant or receipt) + '.owner'
    recovery_owner = recovery_grant + '.owner' if recovery_grant else None
    bound = False
    recovery_bound = False
    with os.fdopen(5, 'rb') as stream:
        env = json.loads(stream.read(4 * 1024 * 1024 + 1))
    code = 125
    startup = time.monotonic() + 8
    root = Path('/private/tmp') / ('coldharvest-' + str(os.getuid()))
    endpoint = tempfile.TemporaryDirectory(prefix='j-', dir=root)
    with endpoint as directory:
        address = os.path.join(directory, 'job.sock')
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(address)
            listener.listen(1)
            stage = 'admission'
            try:
                if cancelled():
                    raise RuntimeError('solve cancelled before job registration')
                manifest = os.path.join(directory, 'job.plist')
                with open(manifest, 'xb') as output:
                    plistlib.dump({'Label': label, 'RunAtLoad': True, 'LaunchOnlyOnce': True,
                                   'KeepAlive': False, 'ProcessType': 'Interactive',
                                   'LimitLoadToSessionType': 'Aqua' if aqua else 'Background',
                                   'ProgramArguments': ['/usr/bin/python3', '-I', os.path.abspath(__file__),
                                                        '--job', address, target, str(os.getpid())]}, output)
                if launchctl('bootstrap', domain, manifest).returncode:
                    raise RuntimeError('temporary solve job unavailable')
                while not select.select([listener], [], [], .05)[0]:
                    if cancelled() or time.monotonic() >= startup:
                        raise RuntimeError('solve job startup interrupted')
                with listener.accept()[0] as control:
                    control.settimeout(5)
                    pid = peer(control)
                    listing = launchctl('print', target)
                    leader = re.search(rb'^\s*pid = (\d+)\s*$', listing.stdout, re.MULTILINE)
                    if listing.returncode or not leader or int(leader[1]) != pid:
                        raise RuntimeError('unexpected launchd service identity')
                    candidate = coalition(pid)
                    if not candidate or candidate == own or members(candidate) != 1 or receive(control, 1, True) != b'R':
                        raise RuntimeError('could not bind a dedicated resource coalition')
                    cid = candidate
                    # The connected sockets outlive the pathname. Remove the rendezvous
                    # before starting work so loss of the controller leaves no socket.
                    endpoint.cleanup()
                    # Publish before authorizing work. A later admission revokes the
                    # grant before reading this identity, fencing a concurrent start.
                    identity = {'boot': boot_session(), 'coalition': cid, 'service': target}
                    publish_owner(owner_path, identity)
                    bound = True
                    if recovery_owner:
                        publish_owner(recovery_owner, identity)
                        recovery_bound = True
                    if grant and not os.path.isfile(grant):
                        raise RuntimeError('scratch grant was revoked')

                    payload = json.dumps(([binary, *args], env, os.getcwd(), json.loads(memory))).encode()
                    send_startup(control, payload)
                    started = receive(control, 1, True)
                    if started == b'E':
                        raise RuntimeError('worker admission failed')
                    if started not in (b'P', b'M', *DISK_STATUS.values()):
                        raise RuntimeError('solve job did not report startup')
                    os.write(3, started)
                    if started != b'P':
                        return 125
                    stage = 'exit reporting'
                    while not cancelled():
                        if control in select.select([4, control], [], [], 1)[0]:
                            code = struct.unpack('!i', receive(control, 4, True))[0]
                            if code == MEMORY_LIMIT:
                                os.write(3, b'O')
                                code = 137
                            elif code in DISK_STATUS:
                                os.write(3, DISK_STATUS[code])
                                code = 125
                            elif code in JOB_STATUS_STAGE:
                                report_control_failure(JOB_STATUS_STAGE[code])
                                code = 125
                            break
            except JOB_ERRORS:
                report_control_failure(stage)
                code = 125
            finally:
                # Close the controller socket first. The worker now owns graceful
                # shutdown, detached descendants, and its own service removal.
                # The Node supervisor allows six seconds after TERM. Share a single
                # five-second cleanup window, including launchctl and receipt publication.
                try:
                    until = time.monotonic() + 5
                    if cid is not None:
                        await_empty(cid, pid, until - .7)
                    remove(target, until)
                    # No credentials or arguments are stored in this private, single-use receipt.
                    with open(receipt, 'xb') as result:
                        result.write(b'stopped\n')
                    if bound:
                        Path(owner_path).unlink(missing_ok=True)
                    if recovery_bound:
                        Path(recovery_owner).unlink(missing_ok=True)
                except JOB_ERRORS:
                    report_control_failure('teardown')
                    code = 125
    return code if code >= 0 else 128 - code


if __name__ == '__main__':
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sig, stop)
    try:
        if sys.argv[1] == '--job':
            job(*sys.argv[2:])
        elif sys.argv[1] == '--settled':
            sys.exit(0 if settled(sys.argv[2]) else 1)
        else:
            sys.exit(supervise(*sys.argv[1:6], sys.argv[6:]))
    except JOB_ERRORS:
        # Here no supervisor stage was reached (or a read-only recovery failed).
        if sys.argv[1] in ('--job', '--settled'):
            report_job_failure('admission' if sys.argv[1] == '--job' else 'teardown')
        else:
            report_control_failure('admission')
        sys.exit(125)
