import { isCancel, text } from '@clack/prompts';
import { publicationSlugError, type PublicationSlugPrompt } from '../launch/publish/github.ts';
import { usesClack } from '../presenter.ts';
import { PromptCancelled } from './local.ts';

export const promptPublicationSlug: PublicationSlugPrompt = async ({ initialValue, taken, signal }) => {
  if (!process.stdin.isTTY || !usesClack({ stdout: process.stdout, env: process.env })) return null;
  const answer = await text({
    message: taken ? 'That repository name is taken. Choose another name' : 'Name for the new private repository',
    initialValue,
    ...(signal && { signal }),
    validate: (value) => publicationSlugError(value ?? ''),
  });
  if (isCancel(answer)) throw new PromptCancelled();
  return answer;
};
