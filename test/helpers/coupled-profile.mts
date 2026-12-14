import * as fs from 'node:fs/promises';
import path from 'node:path';

export class CoupledProfile {
  readonly started = performance.now();
  readonly phases: Record<string, number> = {};
  readonly operations: Record<string, { calls: number; ms: number }> = {};
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  async measure<T>(phase: string, action: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await action();
    } finally {
      this.phases[phase] = (this.phases[phase] ?? 0) + performance.now() - start;
    }
  }
  async operation<T>(kind: string, action: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await action();
    } finally {
      const item = (this.operations[kind] ??= { calls: 0, ms: 0 });
      item.calls++;
      item.ms += performance.now() - start;
    }
  }
  async report(extra: Record<string, unknown>) {
    const directory = process.env.COLDHARVEST_TEST_PROFILE;
    if (!directory) return;
    await fs.mkdir(directory, { recursive: true });
    await fs.appendFile(
      path.join(directory, `cases-${process.pid}.ndjson`),
      JSON.stringify({
        name: this.name,
        pid: process.pid,
        ms: performance.now() - this.started,
        phases: this.phases,
        operations: this.operations,
        ...extra,
      }) + '\n'
    );
  }
}
