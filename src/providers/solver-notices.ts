// What the client says to a model session that is already running (#147): once for each guidance value it crosses, as
// the budget text it was given promises ("you are told once"), and once when it keeps running commands that do nothing.
// Codex takes it as `turn/steer`, Claude Code as a further user message on its open input. It is handed over only while
// a tool call runs whose result the model must answer: the notice goes with that result, never after the last answer.
// A guidance value never stops work. A run of empty commands does.
import { observedLimits, type NoticeLimit, type NoticeRecord } from './types.ts';

/** Commands in a row that do nothing before the session is told, and the number it may not pass. */
export const emptyCommandNotice = 10;
export const emptyCommandLimit = 40;
export const emptyCommandStop = `more than ${emptyCommandLimit} commands in a row that do nothing`;

const nothing = String.raw`(?:true|:|\/(?:usr\/)?bin\/true|exit(?: 0)?)`;
const emptyLine = new RegExp(String.raw`^(?:${nothing}(?:\s*(?:;|&&|\|\|)\s*${nothing})*\s*;?)?$`);
/**
 * Whether a shell command has no effect and no output, whatever it is run on: nothing, comments, or `true` and `:`
 * alone or joined. Anything else counts as work: a repeated command, a wait, a failing one, and one the shell refuses.
 */
export function emptyCommand(command: string): boolean {
  if (command.length > 1000) return false;
  const script = /^(?:\/(?:usr\/)?bin\/)?(?:ba)?sh -l?c (?:'([^']*)'|"([^"$`\\]*)")$/.exec(command.trim());
  return (script ? (script[1] ?? script[2]!) : command)
    .split('\n')
    .every((line) => emptyLine.test(line.replace(/(^|[\s;])#.*$/, '$1').trim()));
}

const labels: Readonly<Record<NoticeLimit, string>> = {
  jointTokens: 'output and reasoning tokens',
  toolCalls: 'research tool calls',
  searchCalls: 'searches',
  fetchCalls: 'page fetches',
  maxCommands: 'sandbox commands',
  maxFiles: 'live files',
};
export type NoticeCounts = Readonly<Partial<Record<NoticeLimit, number>>>;

/**
 * Hands one text to the harness, and calls `taken` once the harness has it (a reply on Codex, a completed write on
 * Claude Code). A harness that is ending takes nothing: that costs the notice alone, so it never throws.
 */
export type NoticeSender = (text: string, taken: () => void) => void;
type NoticeItem =
  | { kind: 'guidance'; limit: NoticeLimit; value: number; observed: number }
  | { kind: 'empty_commands'; observed: number };

/** The notices of one session, and its count of commands that do nothing. */
export class SolverNotices {
  /** What the harness took, in order. `read` turns true once the model answered after a tool result that followed it. */
  readonly records: NoticeRecord[] = [];
  /** Whether anything was handed over, taken or not. */
  spoken = false;
  /** Whether the session ran more empty commands in a row than it may. */
  exhausted = false;
  private readonly guidance: ReadonlyMap<NoticeLimit, number>;
  private readonly said = new Set<NoticeLimit | 'emptyCommands'>();
  private readonly waiting = new Map<NoticeRecord, 'taken' | 'returned'>();
  private readonly answers = new Set<string>();
  private queue: { items: NoticeItem[]; text: string }[] = [];
  private send: NoticeSender | null = null;
  private empty = 0;

  constructor(guidance: Readonly<Partial<Record<NoticeLimit, number | null>>>) {
    this.guidance = new Map(
      observedLimits.flatMap((limit) => (guidance[limit] == null ? [] : [[limit, guidance[limit]] as const]))
    );
  }
  open(send: NoticeSender): void {
    this.send = send;
  }
  /** Nothing is said to a session whose output is accepted or that has ended. */
  close(): void {
    this.send = null;
    this.queue = [];
  }

  /** The counts so far: every guidance value newly passed is named in one notice. */
  observe(counts: NoticeCounts): void {
    if (!this.send) return;
    const crossed = [...this.guidance].flatMap(([limit, value]) => {
      const observed = counts[limit];
      return observed === undefined || observed <= value || this.said.has(limit) ? [] : [{ limit, value, observed }];
    });
    if (!crossed.length) return;
    for (const { limit } of crossed) this.said.add(limit);
    const list = crossed.map(({ limit, value, observed }) => `${observed} ${labels[limit]} (guidance ${value})`);
    this.queue.push({
      items: crossed.map((crossing) => ({ kind: 'guidance' as const, ...crossing })),
      text:
        `Budget notice: this session has passed ${crossed.length === 1 ? 'a guidance value' : 'guidance values'}: ${list.join('; ')}. ` +
        'Nothing is stopped and your answer is still accepted. Finish the work the task still needs, then submit your output.',
    });
  }

  /** A command that does nothing has succeeded. */
  emptied(): void {
    this.empty++;
    if (this.empty > emptyCommandLimit) this.exhausted = true;
    if (this.empty < emptyCommandNotice || !this.send || this.said.has('emptyCommands')) return;
    this.said.add('emptyCommands');
    this.queue.push({
      items: [{ kind: 'empty_commands', observed: this.empty }],
      text:
        `Notice: your last ${this.empty} commands did nothing. No time has to be filled here, and waiting brings nothing new. ` +
        'If your output was rejected, correct the named paths and submit it again; otherwise go on with the task or submit what you have. ' +
        `The session is stopped after ${emptyCommandLimit} such commands in a row.`,
    });
  }
  /** Any other command or tool call, and a command that failed: the session is working. */
  worked(): void {
    this.empty = 0;
  }

  /** A tool call is running whose result the model must answer: what is to be said goes out now. */
  deliver(): void {
    const { send, queue } = this;
    if (!send || !queue.length) return;
    this.queue = [];
    this.spoken = true;
    for (const { items, text } of queue) {
      const at = new Date().toISOString();
      send(text, () => {
        for (const item of items) {
          const record: NoticeRecord = { ...item, at, text, read: false };
          this.records.push(record);
          this.waiting.set(record, 'taken');
        }
      });
    }
  }
  /** A tool result went to the model: what the harness took before it goes with it or with the next one. */
  toolResult(): void {
    for (const [record, state] of this.waiting) if (state === 'taken') this.waiting.set(record, 'returned');
  }
  /** The model produced content in this response. A new one has read what went out with an earlier tool result. */
  answered(response: string): void {
    if (this.answers.has(response)) return;
    this.answers.add(response);
    for (const [record, state] of this.waiting)
      if (state === 'returned') {
        record.read = true;
        this.waiting.delete(record);
      }
  }
}
