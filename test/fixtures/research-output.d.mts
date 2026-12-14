import type { ExecutionRequest, ReturnedResearch } from '../../src/providers/types.ts';
export function researchOutput(request: ExecutionRequest, outputs: readonly unknown[], providers?: readonly ('openai' | 'anthropic')[]): ReturnedResearch;
export function parallelSolveBarrier(file: string, request: ExecutionRequest, enabled: boolean | undefined, signal?: AbortSignal | null): Promise<void>;
