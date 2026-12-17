// Native protocol emulators only; all launched executables live in this disposable fixture.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { SubscriptionExecutor } from '../../src/providers/subscription.ts';
import type { ExecutorFactory } from '../../src/workflow/execution.ts';

export async function nativeProfileFixture(f: any) {
  const bin = path.join(f.scratch, 'native-profile');
  await fs.mkdir(bin, { mode: 0o700 });
  for (const name of ['codex', 'claude']) {
    await fs.copyFile(new URL('../fixtures/native-provider.mjs', import.meta.url), path.join(bin, name));
    await fs.chmod(path.join(bin, name), 0o700);
  }
  await fs.copyFile(new URL('../fixtures/research-output.mjs', import.meta.url), path.join(bin, 'research-output.mjs'));
  await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}');
  const scenario: Record<string, any> = {
    mode: 'success',
    claudeVersion: '2.1.293',
    toolCalls: 1,
    outputs: (await researchFixtures()).outputs,
    catalog: ['synthetic-openai', 'synthetic-anthropic', 'gpt-6-luna', 'claude-haiku-5-5'].map((model) => ({
      model,
      inputModalities: ['text'],
      supportedReasoningEfforts: ['low', 'high', 'max'].map((reasoningEffort) => ({ reasoningEffort })),
    })),
    usageTotals: [{ inputTokens: 100, outputTokens: 20, reasoningOutputTokens: 5, cachedInputTokens: 0 }],
  };
  const save = () => fs.writeFile(path.join(bin, 'scenario.json'), JSON.stringify(scenario));
  await save();
  const env = { PATH: process.env.PATH, HOME: f.scratch };
  const factory: ExecutorFactory = (_task, root) =>
    new SubscriptionExecutor({
      root,
      env,
      binaries: { codex: path.join(bin, 'codex'), claude: path.join(bin, 'claude') },
    });
  const audit = async (): Promise<any[]> => {
    try {
      // The fixture provider may still be writing its last line: only complete lines are read.
      const text = await fs.readFile(path.join(bin, 'audit.ndjson'), 'utf8');
      return text
        .slice(0, text.lastIndexOf('\n') + 1)
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };
  return { factory, scenario, save, audit, bin, env };
}
