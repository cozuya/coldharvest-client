import { ProviderError, requiresRetrieval, type AnyRequest } from './types.ts';

// Tool availability, citations and a started lookup do not establish fresh retrieval.
// Keep native completion evidence separate from the activity displayed to the participant.
export class NativeRetrieval {
  private readonly calls = new Map<string, { name: string; state: 'pending' | 'succeeded' | 'failed' }>();

  start(id: unknown, name: string): void {
    if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(id)) throw new ProviderError('invalid_output');
    const previous = this.calls.get(id);
    if (previous && previous.name !== name) throw new ProviderError('invalid_output');
    if (!previous) this.calls.set(id, { name, state: 'pending' });
  }

  complete(id: unknown, failed = false): void {
    const call = typeof id === 'string' ? this.calls.get(id) : undefined;
    if (!call) throw new ProviderError('invalid_output');
    const state = failed ? 'failed' : 'succeeded';
    if (call.state !== 'pending' && call.state !== state) throw new ProviderError('invalid_output');
    call.state = state;
  }

  /** Why the evidence the request requires is not complete at this moment, or null when it is. */
  missing(request: AnyRequest): ProviderError | null {
    try {
      this.require(request);
      return null;
    } catch (error) {
      return error instanceof ProviderError ? error : new ProviderError('invalid_output');
    }
  }
  require(request: AnyRequest): void {
    const calls = [...this.calls.values()];
    if (calls.some((call) => call.state === 'pending'))
      throw new ProviderError('unsupported_capability', 'completed native retrieval evidence');
    if (requiresRetrieval(request) && !calls.some((call) => call.state === 'succeeded'))
      throw calls.some((call) => call.state === 'failed')
        ? new ProviderError('transport')
        : new ProviderError('unsupported_capability', 'successful native retrieval evidence');
  }
}
