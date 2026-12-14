// Source-only orchestration/readback. The CLI caller supplies isolated policy/account and spend admission.
import {
  canaryResearchStep,
  evaluateTarget,
  latestInvocation,
  GateRefusal,
  type Gate,
  type EvaluationTarget,
  type EvaluationResult,
  type PipelineStep,
} from './live-gate-lib.mts';
import { longHaulVerdict } from './long-haul-plan.mts';
import type { RouteSpend } from '../src/launch/route-check.ts';
import { computationLogPath } from '../src/launch/solve.ts';

export type LongHaulObservation = { executionId: string; verdict: ReturnType<typeof longHaulVerdict> };
/** The read-only subset shared by an actual pinned-server store and its disposable coupled fixture. */
export type LongHaulCollections = (name: string) => {
  findOne(query: Record<string, unknown>): Promise<any>;
  find(query: Record<string, unknown>): { toArray(): Promise<any[]> };
};
export async function readLongHaulObservations(
  collection: LongHaulCollections,
  invocationId: string,
  wallMs: number
): Promise<LongHaulObservation[]> {
  const workflow = await collection('workflows').findOne({ invocationId });
  if (!workflow) throw new Error('Long-haul workflow is unavailable.');
  const observations = await collection('execution_observations')
    .find({ workflowId: workflow._id, role: 'solve' })
    .toArray();
  const result: LongHaulObservation[] = [];
  for (const row of observations) {
    const task = await collection('task_operations').findOne({ _id: row.taskId });
    if (!task || task.workflowId !== workflow._id || task.profile?.role !== 'solve')
      throw new Error('Long-haul observation is not bound to its solve task.');
    const snapshots = await collection('snapshots').find({ executionId: row.executionId }).toArray();
    let capturedFiles = 0;
    for (const snapshot of snapshots) {
      // run_files is the server's validated manifest projection; the extra client log is not a produced file.
      const files = await collection('run_files')
        .find({ executionId: row.executionId, captureId: snapshot.captureId, runId: snapshot.runId })
        .toArray();
      capturedFiles = Math.max(capturedFiles, files.filter((file) => file.relativePath !== computationLogPath).length);
    }
    result.push({
      executionId: row.executionId,
      verdict: longHaulVerdict({
        wallMs,
        elapsedMs: row.counts.elapsedMs,
        searchCalls: row.counts.searchCalls,
        commands: row.counts.commands,
        files: row.counts.files,
        capturedFiles,
        role: row.role,
        provider: row.provider,
        mode: row.mode,
        model: row.model,
        effort: task.profile.model.effort,
        delivery: row.delivery,
        archive: workflow.archive,
      }),
    });
  }
  return result.sort((a, b) => a.executionId.localeCompare(b.executionId));
}
export interface LongHaulReport {
  format: 'long-haul-canary-v1';
  evaluationTarget: string;
  route: 'openai' | 'anthropic';
  passed: boolean;
  failedAt: 'evaluation' | 'run' | 'evidence' | 'spend' | null;
  error: string | null;
  evaluation: EvaluationResult | null;
  run: PipelineStep | null;
  wallMs: number;
  observations: LongHaulObservation[];
  spend: (RouteSpend & { roomMicrousd: number }) | null;
}
/** Quick emulators deliberately fail duration/count criteria. Only the live check supplies long-haul evidence. */
export async function longHaulCanary(
  gate: Gate,
  target: EvaluationTarget,
  route: 'openai' | 'anthropic',
  read: (invocationId: string, wallMs: number) => Promise<LongHaulObservation[]>
): Promise<LongHaulReport> {
  if (target.label !== 'open') throw new GateRefusal('The long-haul canary needs a labelled-open evaluation target.');
  const report: LongHaulReport = {
    format: 'long-haul-canary-v1',
    evaluationTarget: target.id,
    route,
    passed: false,
    failedAt: 'evaluation',
    error: null,
    evaluation: null,
    run: null,
    wallMs: 0,
    observations: [],
    spend: null,
  };
  try {
    const previous = (await latestInvocation(gate))?.invocationId;
    report.evaluation = await evaluateTarget(gate, target, route);
    const resolved = await latestInvocation(gate);
    if (
      report.evaluation.end !== 'accepted' ||
      report.evaluation.screens.at(-1)?.verdict !== 'check_passed' ||
      !resolved?.workflow?.selection ||
      resolved.invocationId === previous
    )
      return report;
    const targetId = resolved.workflow.selection.targetId;
    report.failedAt = 'run';
    const started = performance.now();
    report.run = await canaryResearchStep(gate, { kind: 'run', target: targetId, fresh: true }, 'long_haul');
    report.wallMs = Math.floor(performance.now() - started);
    const run = report.run;
    if (
      run.error ||
      run.stopped ||
      run.code !== 0 ||
      run.status !== 'completed' ||
      run.archive !== 'complete' ||
      !run.runId ||
      !run.invocationId ||
      run.targetId !== targetId
    ) {
      report.error = run.error;
      return report;
    }
    report.failedAt = 'evidence';
    report.observations = await read(run.invocationId, report.wallMs);
    // One enabled provider and one uninterrupted scripted solve: retries/failures remain visible as failed checks.
    report.passed =
      report.observations.length === 1 &&
      report.observations[0]!.verdict.passed &&
      report.observations[0]!.verdict.evidence.provider === route;
    if (report.passed) report.failedAt = null;
    return report;
  } catch (error) {
    report.error = error instanceof Error ? error.name : 'unknown error';
    return report;
  }
}
export function finishLongHaulReport(report: LongHaulReport, spend: RouteSpend, roomMicrousd: number): LongHaulReport {
  const counted = spend.measured && spend.microusd <= roomMicrousd;
  return {
    ...report,
    spend: { ...spend, roomMicrousd },
    passed: report.passed && counted,
    failedAt: report.passed && !counted ? 'spend' : report.failedAt,
  };
}
