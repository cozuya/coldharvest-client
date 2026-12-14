// Recorded event shapes for retained go-v1 workflow and recovery tests.
import type { ExecutionRequest, ReturnedResearch } from '../../src/providers/types.ts';

export function openaiEvents(request: ExecutionRequest, research: ReturnedResearch, mode = 'success', toolCalls = 1): any[] {
  const model = mode === 'rollback' ? 'replacement-model' : request.task.model.modelId;
  const base = { id: 'resp_fixture', model, reasoning: { effort: request.task.model.effort }, output: [], status: 'in_progress' };
  const events: any[] = [{ type: 'response.created', response: base }];
  const output: any[] = [];
  if (request.task.model.capabilities.includes('retrieval') && mode !== 'no_retrieval') {
    for (let i = 0; i < toolCalls; i++) {
    const tool = { type: 'web_search_call', id: i ? `ws_fixture_${i}` : 'ws_fixture', status: 'completed', action: { type: 'search', query: 'synthetic research', sources: [] } };
    events.push({ type: 'response.output_item.added', output_index: 0, item: { ...tool, status: 'in_progress' } });
    events.push({ type: 'response.output_item.done', output_index: 0, item: tool });
    output.push(tool);
    }
  }
  if (mode === 'forbidden_tool') events.push({ type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_bad', name: 'shell', arguments: '{}' } });
  if (mode === 'refusal') return [...events, { type: 'response.refusal.delta', delta: 'Synthetic refusal' }];
  const text = JSON.stringify(research);
  const message = { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  events.push({ type: 'response.output_item.added', item: { ...message, status: 'in_progress', content: [] } });
  events.push({ type: 'response.output_text.delta', item_id: 'msg_fixture', content_index: 0, delta: text });
  events.push({ type: 'response.output_text.done', item_id: 'msg_fixture', content_index: 0, text });
  output.push(message);
  if (mode !== 'partial') events.push({ type: 'response.completed', response: { ...base, status: 'completed', output, usage: { input_tokens: 100, output_tokens: 200, total_tokens: 300 } } });
  return events.map((event, sequence_number) => ({ ...event, sequence_number }));
}
export function anthropicEvents(request: ExecutionRequest, research: ReturnedResearch, mode = 'success', sequence = 0, toolCalls = 1): any[] {
  const model = mode === 'rollback' ? 'replacement-model' : request.task.model.modelId;
  const events: any[] = [{ type: 'message_start', message: { id: `msg_fixture_${sequence}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } }];
  let index = 0;
  const block = (content: any, delta?: any) => {
    events.push({ type: 'content_block_start', index, content_block: content });
    if (delta) events.push({ type: 'content_block_delta', index, delta });
    events.push({ type: 'content_block_stop', index });
    index++;
  };
  if (request.task.model.capabilities.includes('retrieval') && mode !== 'no_retrieval') {
    for (let i = 0; i < toolCalls; i++) {
    const id = `srvtoolu_fixture_${sequence}${i ? `_${i}` : ''}`;
    block({ type: 'server_tool_use', id, name: 'web_search', input: {} }, { type: 'input_json_delta', partial_json: '{"query":"synthetic research"}' });
    block({ type: 'web_search_tool_result', tool_use_id: id, content: mode === 'tool_error' ? { type: 'web_search_tool_result_error', error_code: 'too_many_requests' } : mode === 'max_uses' ? { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } : [{ type: 'web_search_result', url: 'https://example.invalid/paper', title: 'Synthetic paper', encrypted_content: 'exact-encrypted-fixture' }] });
  }
    // #46 B10: a hosted web fetch of a retrieved page (Anthropic web_fetch_20250910 result shape).
    if (mode === 'fetch') {
      const id = `srvtoolu_fetch_${sequence}`;
      block({ type: 'server_tool_use', id, name: 'web_fetch', input: {} }, { type: 'input_json_delta', partial_json: '{"url":"https://example.invalid/paper"}' });
      block({ type: 'web_fetch_tool_result', tool_use_id: id, content: { type: 'web_fetch_result', url: 'https://example.invalid/paper', retrieved_at: '2026-11-07T00:00:00Z', content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'SYNTHETIC fetched page' }, title: 'Synthetic paper' } } });
    }
    }
  if (mode === 'forbidden_tool') block({ type: 'tool_use', id: 'toolu_bad', name: 'shell', input: { command: 'never execute' } });
  if (mode === 'pause' && request.task.profile?.thinking !== 'disabled') block({ type: 'thinking', thinking: 'Synthetic visible summary', signature: 'exact-signature-fixture' });
  else if (mode !== 'refusal' && mode !== 'pause' && mode !== 'max_tokens') block({ type: 'tool_use', id: `toolu_final_${sequence}`, name: 'launch' in request.task ? 'submit' : 'submit_research', input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(research) });
  if (mode !== 'partial') {
    events.push({ type: 'message_delta', delta: { stop_reason: mode === 'pause' ? 'pause_turn' : mode === 'refusal' ? 'refusal' : mode === 'max_tokens' ? 'max_tokens' : 'tool_use', stop_sequence: null }, usage: { output_tokens: mode === 'max_tokens' ? (request.task.profile?.limits.maxOutputTokens ?? 4096) : 200, server_tool_use: { web_search_requests: 1, ...(mode === 'fetch' ? { web_fetch_requests: 1 } : {}) } } });
    events.push({ type: 'message_stop' });
  }
  return events;
}
export const sse = (events: any[]) => events.map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join('');
export function streaming(text: string, chunk = 1024, failure = false): Response {
  const bytes = Buffer.from(text);
  let offset = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset < bytes.length) { controller.enqueue(bytes.subarray(offset, offset + chunk)); offset += chunk; }
      else if (failure) controller.error(new Error('synthetic stream reset'));
      else controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream', 'x-request-id': 'http_fixture', 'request-id': 'http_fixture' } });
}
