import { z } from 'zod';
import { sha256Schema } from '@coldharvest/contracts/go-v2';
import type { LaunchUpload } from '../journal.ts';
import type { LaunchTransfer } from '../transfer.ts';

const capturedStream = z.object({ sha256: sha256Schema, byteLength: z.number().int().nonnegative() });
const capturedStreams = z.object({ captures: z.array(capturedStream) });
const capturedEvidence = capturedStreams.extend({
  format: z.literal('launch-execution-evidence-v1'),
  earlier: z.array(capturedStreams).optional(),
});
const textBlock = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['text', 'input_text', 'output_text']), text: z.string() }),
  z.object({ type: z.literal('thinking'), thinking: z.string(), signature: z.string().optional() }),
  z.object({ type: z.literal('redacted_thinking'), data: z.string() }),
  z.object({ type: z.literal('refusal'), refusal: z.string() }),
  z.object({ type: z.enum(['tool_use', 'server_tool_use']), input: z.json() }),
  z.object({ type: z.enum(['tool_result', 'web_search_tool_result', 'web_fetch_tool_result']), content: z.json() }),
]);
const inputMessages = z.array(z.object({ content: z.union([z.string(), z.array(textBlock)]) }));
const privateTextFields = z.object({
  system: z.string().optional(),
  user: z.string().optional(),
  instructions: z.string().optional(),
  input: z.union([z.string(), inputMessages]).optional(),
  messages: inputMessages.optional(),
});
const privateProviderInput = privateTextFields.extend({ body: privateTextFields.optional() });
const hasTextFields = (input: z.infer<typeof privateTextFields>) =>
  [input.system, input.user, input.instructions, input.input, input.messages].some((value) => value !== undefined);

function privateStrings(value: unknown, into: Set<string>) {
  const remaining = [value];
  while (remaining.length) {
    const next = remaining.pop();
    if (typeof next === 'string' && next.trim()) into.add(next);
    else if (Array.isArray(next)) for (const item of next) remaining.push(item);
    else if (next && typeof next === 'object')
      for (const [key, item] of Object.entries(next))
        if (key !== 'type' && key !== 'role' && key !== 'id') remaining.push(item);
  }
}

export async function publicationPrivateInputs(
  transfer: Pick<LaunchTransfer, 'store' | 'download'>,
  uploads: readonly LaunchUpload[],
  signal: AbortSignal
) {
  const texts = new Set<string>();
  const digests = new Set<string>();
  const inspected = new Set<string>();
  let inputBytes = 0;
  for (const upload of uploads) {
    signal.throwIfAborted();
    if (upload.purpose !== 'input' && upload.purpose !== 'provider_evidence') continue;
    if (upload.byteLength > 0) digests.add(upload.sha256);
    const capture = upload.purpose === 'provider_evidence' && upload.label.startsWith('evidence:');
    // A finalized launch prompt is public. Protect its exact runtime envelope via the digest,
    // while allowing the same public prompt text within named research outputs.
    const privateInput = upload.purpose === 'input' && !upload.finalized;
    if (!capture && !privateInput) continue;
    const identity = upload.purpose + ':' + upload.sha256;
    if (inspected.has(identity)) continue;
    inspected.add(identity);
    const held = await transfer.store.find(upload.sha256, upload.byteLength);
    inputBytes += upload.byteLength;
    if (inputBytes > 32 * 1024 * 1024)
      throw new Error('The selected attempt’s retained inputs exceed the publication scan bound.');
    const bytes = held
      ? await transfer.store.read(held)
      : upload.finalized && upload.artifact
        ? await transfer.download(upload.artifact, signal)
        : null;
    if (!bytes)
      throw new Error('A retained private input or capture inventory is unavailable for the publication scan.');
    if (privateInput && !upload.mediaType.startsWith('application/json')) {
      if (upload.mediaType.startsWith('text/')) texts.add(new TextDecoder('utf8', { fatal: true }).decode(bytes));
      continue;
    }
    const value: unknown = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
    if (capture) {
      const record = capturedEvidence.parse(value);
      for (const { sha256, byteLength } of [
        ...record.captures,
        ...(record.earlier ?? []).flatMap(({ captures }) => captures),
      ])
        if (byteLength > 0) digests.add(sha256);
      continue;
    }
    const parsed = privateProviderInput.safeParse(value);
    if (!parsed.success || !(hasTextFields(parsed.data) || (parsed.data.body && hasTextFields(parsed.data.body))))
      throw new Error('A pending private input could not be inspected for publication.');
    for (const part of [parsed.data, parsed.data.body]) {
      if (!part) continue;
      const { system, user, instructions, input: body, messages } = part;
      const messageTexts = [...(messages ?? []), ...(Array.isArray(body) ? body : [])].map(({ content }) => content);
      for (const text of [system, user, instructions, typeof body === 'string' ? body : undefined, ...messageTexts])
        privateStrings(text, texts);
    }
  }
  return { texts: [...texts], digests: [...digests] };
}
