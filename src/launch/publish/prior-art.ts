import { noveltyHeadlineText } from '@coldharvest/contracts/go-v2';
import { noveltyAccessKey } from '../novelty-source.ts';
import { publicationCitationKey } from './readme.ts';
import type { PublicationEvidence } from './workflow.ts';
import type { PublicationOutreachInput } from './outreach.ts';

type Paper = NonNullable<PublicationEvidence['literature']>[number];

function normalized(value: string) {
  // Keep formula operators, accents, digits and author order. Initials may or may not be spaced.
  return value
    .normalize('NFC')
    .toLowerCase()
    .replace(/[‐‑–—]/gu, '-')
    .replace(/\.(?!\d)|(?<!\d)\./gu, ' ')
    .replace(/[,;:?"“”‘’]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function preference(url: string) {
  const address = new URL(url);
  const host = address.hostname;
  if (/^(?:dx\.|www\.)?doi\.org$/u.test(host) && /^\/10\.\d{4,9}\//u.test(address.pathname)) return 0;
  if (/(?:^|\.)(?:semanticscholar\.org|researchgate\.net|openalex\.org|academia\.edu)$/u.test(host)) return 4;
  if (
    /(?:^|\.)(?:arxiv\.org|zenodo\.org|github\.com|osf\.io)$/u.test(host) ||
    /^(?:repository|research|eprints|archive)\./u.test(host)
  )
    return 3;
  if (
    /(?:^|\.)(?:springer\.com|sciencedirect\.com|ams\.org|cambridge\.org|wiley\.com|oup\.com|tandfonline\.com|degruyter\.com|worldscientific\.com)$/u.test(
      host
    )
  )
    return 1;
  return 2;
}

/** A reviewer may supply a topic in place of the title of a participant's DOI. Only accept this
 * particular placeholder when its pair of numbered problems identifies exactly one cited title. */
function suppliedTopic(paper: Paper) {
  if (preference(paper.url) !== 0) return;
  const topic = /^(?:Zenodo )?preprint on (.+?) \(participant-supplied DOI\)\.?$/iu.exec(paper.title.trim())?.[1];
  if (topic && new Set(topic.match(/\b\d+\.\d+\b/gu)).size >= 2) return normalized(topic);
  return undefined;
}

/** Keep the first appearance order, even when another report supplies a better link. */
export function publicationReferences(papers: readonly Paper[], omitted: readonly string[]) {
  const identity = (url: string) => {
    const resource = publicationCitationKey(url);
    if (/[?#]/u.test(resource)) return resource;
    const paper = noveltyAccessKey(url);
    return /^(?:arxiv|doi|forum):/u.test(paper) ? paper : resource;
  };
  const originals = new Set(omitted.map(identity));
  const records = new Map<string, Paper>();
  // First resolve repeated addresses. A sparse entry for the same URL may precede the real citation.
  const quality = (paper: Paper) =>
    Number(!!paper.year) + Number(!!paper.authors?.length) - Number(!!suppliedTopic(paper));
  for (const paper of papers) {
    if (originals.has(identity(paper.url))) continue;
    const existing = records.get(paper.url);
    if (
      !existing ||
      quality(paper) > quality(existing) ||
      (quality(paper) === quality(existing) && paper.title.length > existing.title.length)
    )
      records.set(paper.url, paper);
  }
  const groups = new Map<string, { paper: Paper; authorYear: string; url: string }>();
  for (const paper of records.values()) {
    const authors = paper.authors?.map(normalized);
    const authorYear =
      authors?.length && authors.every(Boolean) && paper.year ? JSON.stringify([authors, paper.year]) : '';
    const title = normalized(paper.title);
    const key = authorYear && title ? JSON.stringify([authorYear, title]) : paper.url;
    const group = groups.get(key);
    if (!group) groups.set(key, { paper, authorYear, url: paper.url });
    else if (preference(paper.url) < preference(group.url)) group.url = paper.url;
  }
  for (const [key, group] of groups) {
    const topic = suppliedTopic(group.paper);
    if (!topic || !group.authorYear) continue;
    const matches = [...groups.values()].filter(
      (other) =>
        other !== group &&
        other.authorYear === group.authorYear &&
        !suppliedTopic(other.paper) &&
        (' ' + normalized(other.paper.title) + ' ').includes(' ' + topic + ' ')
    );
    if (matches.length !== 1 || preference(matches[0]!.url) === 0) continue;
    matches[0]!.url = group.url;
    groups.delete(key);
  }
  return [...groups.values()].map(({ paper, url }) => ({
    url,
    label: [...(paper.authors ?? []), paper.title, paper.year].filter(Boolean).join(', '),
  }));
}

/** Keep the contract's multiline record unchanged, including reviewer wording and alternate links.
 * Only fields meant for the public bibliography are projected from provider reports. */
export function publicationSearchEvidence(outreach: PublicationOutreachInput, papers: readonly Paper[]) {
  const { novelty, searchLimits } = outreach;
  return (
    [
      'Search on ' + novelty.checkedAt.slice(0, 10),
      novelty.headline,
      novelty.paperLimit,
      novelty.verdict === 'prior_partial' &&
        ['Reviewer comparison', novelty.relatedWork, novelty.distinction].filter(Boolean).join('\n'),
      searchLimits?.length && 'Recorded search limits\n' + searchLimits.join('\n'),
      papers.length &&
        'Source records\n' +
          papers.map(({ title, authors, year, url }) => JSON.stringify({ title, authors, year, url })).join('\n'),
    ]
      .filter(Boolean)
      .join('\n\n') + '\n'
  );
}

const list = new Intl.ListFormat('en', { type: 'conjunction' });

/** Group the client's recorded coverage categories. Reviewer prose can negate a limitation or name
 * several services, so never infer a service's failure from a word in a free-form note. */
export function conciseSearchLimits({ novelty, searchLimits = [] }: PublicationOutreachInput) {
  const remaining = new Set(searchLimits);
  if (novelty.paperLimit) remaining.delete(novelty.paperLimit);
  const result: string[] = [];
  const views = [
    remaining.delete('One or more searches accessed a source only through abstracts.') && 'abstracts',
    remaining.delete('One or more searches accessed a source only through snippets.') && 'search snippets',
  ].filter((value): value is string => !!value);
  if (views.length) result.push('Some sources were available only as ' + views.join(' or ') + '.');
  const blocked = remaining.delete('One or more searches could not access a source.');
  const paywall = remaining.delete('A paywall limited access to a source.');
  if (blocked) result.push('Some sources were inaccessible.');
  if (paywall) result.push('A paywall limited full-text access.');
  const incomplete = remaining.delete('Part of the search could not be completed.');
  const rateLimited = new Set<string>();
  const partial = new Set<string>();
  for (const limit of remaining) {
    const rate = /^Direct lookups were rate-limited for (.+)\.$/u.exec(limit)?.[1];
    const other =
      /^A recorded limitation applied to the (.+) lookup\.$/u.exec(limit)?.[1] ??
      /^(.+) (?:covered only a subset of available records|returned bibliographic records only|had local archive inspection limits|could not complete a requested lookup|returned abstracts and metadata only)\.$/u.exec(
        limit
      )?.[1];
    if (rate) rateLimited.add(rate);
    else if (other) partial.add(other);
    else continue;
    remaining.delete(limit);
  }
  for (const service of rateLimited) partial.delete(service);
  const services = [
    rateLimited.size && 'Rate limits affected ' + list.format(rateLimited) + '.',
    partial.size && 'Coverage was limited for ' + list.format(partial) + '.',
  ]
    .filter(Boolean)
    .join(' ');
  if (incomplete) result.push('Part of the search could not be completed.');
  const notes = new Set(
    novelty.headline
      ?.split('\n')
      // go-v2.66: an unread source that may settle the claim is a note of its own.
      .filter(
        (line) =>
          line.startsWith(noveltyHeadlineText.couldNotCheck + ':') ||
          line.startsWith(noveltyHeadlineText.unreadDecisive)
      )
      .map(normalized)
  );
  return { limits: [result.join(' '), services, ...remaining].filter(Boolean), notes: notes.size };
}
