// #193: what a provider's refusal of an execution leaves, for a run's failure record and for one of `ch verify`'s steps.
import { launchRefusalLimit, type LaunchExecutionOutcome } from '../providers/types.ts';

/**
 * go-v2.69 (#193): `record` is what may be public: the category of the refusal that stood and whether no response
 * completed before it (no earlier session, nothing submitted). `body` is private: the provider's request IDs of every
 * refused request and its explanation. `sessions` are the execution's sessions in order, the refused one last.
 */
export function providerRefusal(sessions: readonly Pick<LaunchExecutionOutcome, 'launch'>[], submitted: boolean) {
  const refused = sessions.at(-1)?.launch;
  const last = refused?.refusals?.at(-1);
  const requestIds = [...new Set(sessions.flatMap((value) => value.launch?.refusalRequestIds ?? []))].slice(
    0,
    launchRefusalLimit
  );
  return {
    record: {
      category: last && !last.continued ? last.category : null,
      beforeOutput: sessions.length === 1 && refused?.refusedBeforeOutput === true && !submitted,
    },
    body: {
      ...(requestIds.length && { providerRequestIds: requestIds }),
      ...(last?.explanation && { providerExplanation: last.explanation }),
    },
  };
}
