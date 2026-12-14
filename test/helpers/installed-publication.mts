import { publicationManuscript } from './publication-announcement.mts';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { publicationDocumentPaths, type VerificationCheck } from '@coldharvest/contracts/go-v2';
import { publicationApacheLicense } from '../../src/launch/publish/apache-license.ts';

export function publicationPhase(id: string, output: object, outputTokens = 20) {
  const usage = {
    input_tokens: 100,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 20,
  };
  return {
    mode: 'no_retrieval',
    toolCalls: 0,
    research: output,
    submissions: [output],
    searchUsage: usage,
    submitUsage: usage,
    commandUsage: usage,
    noUsage: true,
    postSubmitRawResponses: [
      {
        id,
        usage: {
          inputTokens: 100,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens,
          reasoningOutputTokens: 0,
          totalTokens: 100 + outputTokens,
        },
      },
    ],
  };
}

const gh = String.raw`#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') process.exit(0);
if (args[0] === 'auth' && args[1] === 'token') {
  console.log('fixture-only-token');
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'user') {
  if (args.includes('--include')) {
    console.log('HTTP/2.0 200 OK');
    console.log('X-OAuth-Scopes: ' + (process.env.FIXTURE_CASE === 'missing-workflow' ? 'repo' : 'repo, workflow'));
    console.log('');
  }
  console.log(JSON.stringify({ id: 111, login: 'publication-fixture', name: 'Fixture Researcher', email: 'fixture@example.com' }));
  process.exit(0);
}
const stateFile = path.join(import.meta.dirname, 'publication-github.json');
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
if (args[0] === 'api' && /^repositories\/\d+\/actions\/permissions$/.test(args[1] ?? '')) {
  const id = Number(args[1].split('/')[1]);
  if (!Object.values(state).some((r) => r.id === id) || !args.includes('PUT') || !args.includes('enabled=false'))
    process.exit(15);
  process.exit(0);
}
if (args[0] === 'api' && args[1]?.startsWith('repositories/')) {
  const id = Number(args[1].split('/')[1]);
  const match = Object.entries(state).find(([, r]) => r.id === id);
  if (!match) process.exit(7);
  console.log(JSON.stringify({ id, node_id: 'node-' + id, html_url: 'https://github.com/' + match[0], owner: {id: 111}, private: match[1].private, topics: match[1].topics }));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'graphql') {
  const id = Number(args.find((arg) => arg.startsWith('id=node-'))?.slice(8));
  const remote = Object.values(state).find((r) => r.id === id);
  if (!remote || !args.some((arg)=>arg.includes('updateTopics'))) process.exit(8);
  // A topic write after the first push could remove a topic set by the owner or a push workflow.
  const name = Object.keys(state).find((name) => state[name] === remote);
  const bare = path.join(import.meta.dirname, name.split('/')[1] + '.git');
  const head = spawnSync('/usr/bin/git', ['--git-dir', bare, 'show-ref', '--quiet', '--verify', 'refs/heads/main']);
  if (head.status !== 1) process.exit(14);
  if (process.env.CH_TEST_PUBLICATION_TOPICS_FAIL === '1') process.exit(9);
  const query = args.find((arg) => arg.startsWith('query='));
  remote.topics = JSON.parse(query.split('topicNames:')[1].split('}')[0]);
  writeFileSync(stateFile, JSON.stringify(state));
  console.log(JSON.stringify({data:{updateTopics:{repository:{id:'node-'+id},invalidTopicNames:[]}}}));
  process.exit(0);
}
if (args[0] !== 'api' || args[1] !== 'user/repos') process.exit(11);
const slug = args.find((arg) => /^name=proof-[a-z]+$/.test(arg))?.slice(5);
if (!slug || !args.includes('private=true')) process.exit(12);
const name = 'publication-fixture/' + slug;
if (state[name]) {
  console.log('HTTP/2 422\n\n' + JSON.stringify({ errors: [{ resource: 'Repository', field: 'name',
    code: 'custom', message: 'name already exists on this account' }] }));
  process.exit(1);
}
const bare = path.join(import.meta.dirname, slug + '.git');
const init = spawnSync('/usr/bin/git', ['init', '--bare', '--quiet', bare], { stdio: 'inherit' });
if (init.status !== 0) process.exit(13);
const id = 901 + Object.keys(state).length;
state[name] = { id, private: true, description: args.find((arg) => arg.startsWith('description='))?.slice(12), topics: [] };
writeFileSync(stateFile, JSON.stringify(state));
console.log('HTTP/2 201\n\n' + JSON.stringify({ id, html_url: 'https://github.com/' + name, owner: { id: 111 },
  private: true, visibility: 'private', created_at: new Date().toISOString() }));
`;

const git = String.raw`#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const args = process.argv.slice(2);
const push = args.indexOf('push');
if (push !== -1) {
  const target = args.lastIndexOf('--') + 1;
  const name = /^https:\/\/github\.com\/(publication-fixture\/(proof-[a-z]+))\.git$/.exec(args[target] ?? '');
  if (!name || target < 1) process.exit(14);
  const state = JSON.parse(readFileSync(path.join(import.meta.dirname, 'publication-github.json'), 'utf8'));
  if (!state[name[1]]?.private) process.exit(15);
  args[target] = path.join(import.meta.dirname, name[2] + '.git');
}
const result = spawnSync('/usr/bin/git', args, { stdio: 'inherit' });
process.exit(result.status ?? 16);
`;

export async function installedPublicationFixtures(bin: string) {
  const repositories = path.join(bin, 'publication-github.json');
  const paper = path.join(bin, 'publication-paper.html');
  await fs.writeFile(repositories, '{}', { mode: 0o600 });
  await fs.writeFile(
    paper,
    '<article><div class="ltx_author"><span class="ltx_personname">Paper Author</span>' +
      '<a class="ltx_email" href="mailto:author@example.com">author@example.com</a></div></article>'
  );
  for (const [name, script] of [
    ['gh', gh],
    ['git', git],
  ]) {
    await fs.writeFile(path.join(bin, name!), script!, { mode: 0o700 });
  }
  return { repositories, paper };
}

export function installedPublicationOutput(
  check: VerificationCheck,
  checkedAt: string,
  verify: string,
  claim = 'The stated equality holds.'
) {
  assert.ok(check.statement && check.toolchain && check.checker);
  const docs = Object.fromEntries(publicationDocumentPaths.map((name) => [name, 'Synthetic publication document.\n']));
  return {
    kind: 'publish',
    slug: 'proof-a',
    documents: {
      ...docs,
      'README.md': publicationManuscript(
        'Synthetic verified result',
        claim,
        check.statement.declaration,
        'Copyright ' + new Date().getUTCFullYear() + ' Fixture Researcher.',
        checkedAt.slice(0, 10)
      ),
      'CITATION.cff': JSON.stringify({
        'cff-version': '1.2.0',
        title: 'Synthetic verified result',
        message: 'Cite the checked publication.',
        authors: [{ 'family-names': 'Fixture Researcher' }],
      }),
      LICENSE: publicationApacheLicense,
      NOTICE: null,
      'verify.sh': verify,
    },
  };
}
