// Runs an ES module script under a real pseudo-terminal (Python's pty), sends keystrokes, and returns everything
// the terminal displayed. Used by the `target` editor/echo cases; POSIX only.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

export type PtyPart = { hex: string; wait?: string; delay?: number };
export const keys = (text: string): PtyPart => ({ hex: Buffer.from(text).toString('hex') });
export const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

const driver = String.raw`
import os,pty,subprocess,sys,json,select,time,signal,fcntl,termios,struct
node,script,args,ready,parts=json.loads(sys.stdin.read())
master,slave=pty.openpty()
fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',40,120,0,0))
child=subprocess.Popen([node,'--input-type=module','-e',script,*args],stdin=slave,stdout=slave,stderr=slave,start_new_session=True)
os.close(slave)
output=b''
def wait_for(text):
 global output
 deadline=time.monotonic()+10
 while text not in output:
  if time.monotonic()>deadline:raise RuntimeError('terminal prompt timeout: '+repr(output[-1000:]))
  if select.select([master],[],[],0.1)[0]: output+=os.read(master,65536)
try:
 wait_for(ready.encode())
 for part in parts:
  if 'wait' in part:wait_for(part['wait'].encode())
  if 'delay' in part:time.sleep(part['delay'])
  data=bytes.fromhex(part['hex'])
  while data:
   count=os.write(master,data);data=data[count:]
  time.sleep(0.02)
 deadline=time.monotonic()+10
 while child.poll() is None:
  if time.monotonic()>deadline:raise RuntimeError('terminal child did not exit')
  if select.select([master],[],[],0.05)[0]:
   try:output+=os.read(master,65536)
   except OSError:pass
 while True:
  try:
   if not select.select([master],[],[],0.05)[0]:break
   chunk=os.read(master,65536)
   if not chunk:break
   output+=chunk
  except OSError:break
 if child.returncode!=0:raise RuntimeError('terminal child failed: '+repr(output[-2000:]))
finally:
 if child.poll() is None:os.killpg(child.pid,signal.SIGKILL);child.wait()
 os.close(master)
sys.stdout.write(output.hex())
`;

export function runInPty(script: string, args: string[], ready: string, parts: PtyPart[]): string {
  const run = spawnSync('python3', ['-I', '-c', driver], {
    input: JSON.stringify([process.execPath, script, args, ready, parts]),
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(run.status, 0, `${run.error ?? ''}\n${run.stderr}`);
  return Buffer.from(run.stdout, 'hex').toString('utf8');
}
