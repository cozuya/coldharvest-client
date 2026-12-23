// The macOS verification job's disk guard (src/providers/macos-job.py). The job itself needs Darwin's coalition calls;
// these cases load only the guard and run it over real files, with a scripted free-space reading and a fake clock, so
// the policy is checked on every platform.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src/providers/macos-job.py', import.meta.url));

// Sizes are in MiB. A job may write 2 and must leave 4 free; the volume starts with 100 free. `ticks(n)` runs the
// guard as the job's loop does, every 100 ms, and returns the first stop. Reading the clock costs `clock.cost`.
const harness = String.raw`
import ast, errno, json, os, shutil, stat, sys, types
import time as real_time

source, root = sys.argv[1], sys.argv[2]
tree = ast.parse(open(source).read())
wanted = {'WALK_SLICE', 'WALK_REST', 'WALK_ENTRIES_ALLOWED', 'CLOCK_SLACK_NS', 'DISK_FREE', 'DISK_GROWTH',
          'changed_files', 'Volume', 'DiskGuard'}
nodes = [node for node in tree.body
         if (isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in wanted)
         or (isinstance(node, ast.Assign) and any(getattr(t, 'id', None) in wanted for t in node.targets))]
assert len(nodes) == len(wanted), [getattr(n, 'name', None) for n in nodes]

class Clock:
    now, cost = 0.0, 0.0
    time_ns = staticmethod(real_time.time_ns)
    def monotonic(self):
        self.now += self.cost
        return self.now

MB = 1024 * 1024
clock = Clock()
free = 100
walks = 0
class System:
    # The real module, except that directories in devices report another device.
    devices = {}
    def __getattr__(self, name): return getattr(os, name)
    def fstat(self, fd):
        info = os.fstat(fd)
        return types.SimpleNamespace(st_dev=self.devices.get(info.st_ino, info.st_dev))
system = System()
job = {'time': clock, 'os': system, 'errno': errno, 'stat': stat, 'volume_available': lambda fd: int(space(fd) * MB)}
space = lambda fd: free
exec(compile(ast.Module(body=nodes, type_ignores=[]), source, 'exec'), job)
walk = job['changed_files']
def counted(*args):
    global walks
    walks += 1
    return walk(*args)
job['changed_files'] = counted

project, packages = os.path.join(root, 'project'), os.path.join(root, 'packages')
os.mkdir(project)
os.mkdir(packages)

def write(directory, name, size):
    # Written by the job, so the volume loses the space too.
    global free
    with open(os.path.join(directory, name), 'wb') as out:
        out.write(os.urandom(int(size * MB)))
    free -= size

def start():
    global guard
    real_time.sleep(.05)  # The clone is older than the clock slack, as launching a real job makes it.
    guard = job['DiskGuard']({'directories': [project, packages], 'minFreeBytes': 4 * MB, 'maxGrowthBytes': 2 * MB})
    guard.open()

names = {None: None, job['DISK_FREE']: 'free_space', job['DISK_GROWTH']: 'growth'}
def ticks(count=1):
    for _ in range(count):
        stop = names[guard.check()]
        if stop:
            return stop
        clock.now += .1
    return None
def finish():
    return names[guard.check(finished=True)]

out = []
exec(sys.argv[3])
guard.close()
print(json.dumps(out))
`;

async function run(t: TestContext, scenario: string) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'ch-disk-guard-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = spawnSync('python3', ['-I', '-c', harness, source, root, scenario], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

test('macOS disk guard: another program filling the disk never stops the job (CH-224613)', async (t) => {
  const [during, walked, quiet, after, floor] = await run(
    t,
    String.raw`
start()
write(project, 'a.olean', .5)
# A macOS update writes 80 MiB over a minute, forty times what the job itself may write.
stops = []
for _ in range(600):
    free -= 80 / 600
    stops.append(ticks())
out += [[stop for stop in stops if stop], walks]
# Once the disk is quiet, one more pass at most settles the new level.
ticks(100)
settled = walks
ticks(600)
out += [walks - settled, finish()]
# The floor still counts every program.
free = 3.9
out.append(ticks())
`
  );
  assert.deepEqual(during, []);
  // It measured the job's files, resting between passes rather than on every tick.
  assert.ok((walked as number) >= 1 && (walked as number) <= 13, String(walked));
  assert.equal(quiet, 0);
  assert.equal(after, null);
  assert.equal(floor, 'free_space');
});

test('macOS disk guard: a job whose own files pass the limit is stopped', async (t) => {
  assert.deepEqual(
    await run(
      t,
      String.raw`
start()
write(project, 'a.olean', 1.5)
out.append(ticks(100))
write(project, 'b.olean', .75)
out.append(ticks())
`
    ),
    [null, 'growth']
  );
  // The same beside another program, whose writes neither count nor hide the job's.
  assert.deepEqual(
    await run(
      t,
      String.raw`
start()
write(project, 'a.olean', 1.5)
free -= 30
out.append(ticks(100))
write(project, 'b.olean', .75)
out.append(ticks(100))
`
    ),
    [null, 'growth']
  );
  // Space another program frees hides nothing either, before or after the job's files were first measured.
  assert.deepEqual(
    await run(
      t,
      String.raw`
start()
write(project, 'a.olean', 1.5)
out.append(ticks())
free += 20
out.append(ticks())
write(project, 'b.olean', .75)
out.append(ticks())
`
    ),
    [null, null, 'growth']
  );
  for (const last of ['ticks(100)', 'finish()'])
    assert.deepEqual(
      await run(
        t,
        String.raw`
start()
write(project, 'a.olean', 1.5)
free -= 20
out += [ticks(), walks]
free += 20
out.append(ticks())
write(project, 'b.olean', .75)
out.append(${last})
`
      ),
      [null, 1, null, 'growth'],
      last
    );
});

test('macOS disk guard: only files the job wrote count', async (t) => {
  const [untouched, rewritten] = await run(
    t,
    String.raw`
# The cloned package tree is far over the limit, and older than the job.
write(packages, 'Mathlib.olean', 5)
os.mkdir(os.path.join(packages, 'deep'))
write(os.path.join(packages, 'deep'), 'Old.olean', 3)
start()
free -= 20
out.append(ticks(100))
# A file the job appends to counts whole: how much of a clone is still shared cannot be read.
with open(os.path.join(packages, 'deep', 'Old.olean'), 'ab') as target:
    target.write(b'x')
free -= 20
out.append(ticks(100))
`
  );
  assert.equal(untouched, null);
  assert.equal(rewritten, 'growth');
  const [linked, measured] = await run(
    t,
    String.raw`
start()
write(project, 'a.olean', 1.5)
os.link(os.path.join(project, 'a.olean'), os.path.join(project, 'same.olean'))
write(root, 'outside.bin', 5)
os.symlink(os.path.join(root, 'outside.bin'), os.path.join(project, 'link'))
free -= 20
out += [ticks(100), guard.volumes[guard.descriptors[0]].measured / MB]
`
  );
  // One file under two names is counted once, and a link is not followed.
  assert.equal(linked, null);
  assert.ok((measured as number) >= 1.5 && (measured as number) < 1.6, String(measured));
});

test('macOS disk guard: each volume has its own allowance', async (t) => {
  // The package tree may sit on another volume. 1.25 on each is within both, whatever another program writes beside it.
  assert.deepEqual(
    await run(
      t,
      String.raw`
system.devices[os.stat(packages).st_ino] = 7
left = {project: 100, packages: 100}
space = lambda fd: left[packages if os.fstat(fd).st_ino == os.stat(packages).st_ino else project]
start()
for directory in left:
    write(directory, 'a.olean', 1.25)
    left[directory] -= 1.25
left[project] -= 10
out += [ticks(100), walks > 0]
write(packages, 'b.olean', 1)
left[packages] -= 1
out.append(ticks(100))
`
    ),
    [null, true, 'growth']
  );
  // A large cloned file touched on a volume that lost no space cannot be growth there, nor cause walk after walk.
  assert.deepEqual(
    await run(
      t,
      String.raw`
system.devices[os.stat(packages).st_ino] = 7
left = {project: 100, packages: 100}
space = lambda fd: left[packages if os.fstat(fd).st_ino == os.stat(packages).st_ino else project]
write(packages, 'Mathlib.olean', 5)
start()
os.utime(os.path.join(packages, 'Mathlib.olean'))
left[project] -= 10
out += [ticks(600), walks, finish()]
`
    ),
    [null, 1, null]
  );
});

test('macOS disk guard: files moved during a walk count once, and the last check finds what a walk missed', async (t) => {
  const setup = String.raw`
def moving(source, target, size, passed):
    # The walk passes the project first, one entry per tick here. The file moves as soon as passed() says so.
    global free
    start()
    write(source, 'large.olean', size)
    free -= 20
    clock.cost = 1
    stops = [ticks()]
    while guard.walk:
        if passed(stops) and os.path.exists(os.path.join(source, 'large.olean')):
            os.rename(os.path.join(source, 'large.olean'), os.path.join(target, 'large.olean'))
        stops.append(ticks())
    return [stop for stop in stops if stop]
counted = lambda _: guard.volumes[guard.descriptors[0]].counted
`;
  assert.deepEqual(await run(t, setup + 'out += [moving(project, packages, 1.25, counted), walks]'), [[], 1]);
  // The second entry the walk passes is this directory in the packages, so it has left the project by then.
  const deep = String.raw`
open(os.path.join(project, 'first'), 'w').close()
deep = os.path.join(packages, 'deep')
os.mkdir(deep)
out += [moving(deep, project, 3, lambda stops: len(stops) == 2), walks, finish()]
`;
  assert.deepEqual(await run(t, setup + deep), [[], 1, 'growth']);
});

test('macOS disk guard: a long walk is spread over ticks, and the floor is still checked on each', async (t) => {
  const [spread, floor] = await run(
    t,
    String.raw`
for index in range(400):
    open(os.path.join(packages, str(index)), 'w').close()
start()
clock.cost = .001
free -= 20
first = clock.now
ticks()
within = clock.now - first
used = 1
while guard.walk:
    ticks()
    used += 1
out.append([round(within, 2) <= .16, 4 <= used <= 12])
clock.now += 10
free -= 20
ticks()
assert guard.walk
free = 3
out.append(ticks())
`
  );
  assert.deepEqual(spread, [true, true]);
  // A directory is read entry by entry, so a large one takes many ticks too.
  const [longest] = await run(
    t,
    String.raw`
for index in range(400):
    open(os.path.join(packages, str(index)), 'w').close()
start()
class Listing:
    def __init__(self, fd): self.entries = os.scandir(fd)
    def __iter__(self): return self
    def __next__(self):
        clock.now += .001
        return next(self.entries)
    def __enter__(self): return self
    def __exit__(self, *_): self.close()
    def close(self): self.entries.close()
system.scandir = Listing
free -= 20
longest = 0
while guard.walk or not walks:
    began = clock.now
    ticks()
    longest = max(longest, clock.now - .1 - began)
out.append(round(longest, 3))
`
  );
  assert.ok((longest as number) < 0.06, String(longest));
  // Empty directories hold no file to measure, and still take their share of a tick.
  const [empty] = await run(
    t,
    String.raw`
for index in range(400):
    os.mkdir(os.path.join(packages, str(index)))
start()
clock.cost = .001
free -= 20
used = 1
ticks()
while guard.walk:
    ticks()
    used += 1
out.append(4 <= used <= 12)
`
  );
  assert.equal(empty, true);
  assert.equal(floor, 'free_space');
  // The job exits in the middle of a walk with too much written. The last check starts over, whatever that walk had
  // passed, and measures to the end at once, whatever comes first. The project is walked before the packages.
  for (const [crowded, written] of [
    ['packages', 'project'],
    ['project', 'packages'],
  ])
    assert.deepEqual(
      await run(
        t,
        String.raw`
start()
for index in range(400):
    open(os.path.join(${crowded}, str(index)), 'w').close()
clock.cost = .001
free -= 20
out += [ticks(), bool(guard.walk)]
write(${written}, 'large.olean', 2.25)
out.append(finish())
`
      ),
      [null, true, 'growth'],
      written
    );
});

test('macOS disk guard: a directory swapped for a link or a pipe during the walk is passed over', async (t) => {
  const [stop, measured] = await run(
    t,
    String.raw`
elsewhere = os.path.join(root, 'elsewhere')
os.mkdir(elsewhere)
start()
write(elsewhere, 'other.bin', 5)
# Each is swapped after the walk has read what it is and before the walk opens it.
swaps = {'link': lambda path: os.symlink(elsewhere, path), 'pipe': os.mkfifo}
for name in swaps:
    os.mkdir(os.path.join(project, name))
def swapped(name, *args, **options):
    if name in swaps:
        os.rmdir(os.path.join(project, name))
        swaps.pop(name)(os.path.join(project, name))
    return os.open(name, *args, **options)
system.open = swapped
stop = ticks(20)
assert not swaps and not guard.walk
out += [stop, guard.volumes[guard.descriptors[0]].measured]
`
  );
  assert.equal(stop, null);
  assert.equal(measured, 0);
});

test('macOS disk guard: a file or directory that vanishes during the walk is skipped; an unreadable one is an error', async (t) => {
  const [vanished] = await run(
    t,
    String.raw`
for name in ('x', 'y'):
    os.mkdir(os.path.join(project, name))
    write(os.path.join(project, name), 'temporary', .25)
start()
listing = job['changed_files'](guard.descriptors, 0)
next(listing)
for name in ('x', 'y'):
    shutil.rmtree(os.path.join(project, name))
out.append(sum(size for _, size in listing))
`
  );
  assert.equal(vanished, 0);
  if (process.getuid?.() === 0) return;
  const [refused] = await run(
    t,
    String.raw`
os.mkdir(os.path.join(project, 'closed'))
start()
os.chmod(os.path.join(project, 'closed'), 0)
free -= 20
try:
    out.append(ticks())
except OSError as error:
    out.append(type(error).__name__)
os.chmod(os.path.join(project, 'closed'), 0o700)
`
  );
  // job() reports it as a disk sampling failure: the job's own files could not be measured, so it does not go on.
  assert.equal(refused, 'PermissionError');
});
