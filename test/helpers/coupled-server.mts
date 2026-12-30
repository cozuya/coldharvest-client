// Source-only access to the accepted, disposable server checkout. Never bundled.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
// Server #54 B09 final head. The consumed contract artifact is the go-v1.10 export from B04a (6d6981e); the later server
// commits leave those inputs unchanged.
export const COUPLED_SERVER_COMMIT = '2629800b3cddc08ad2a69d2b59092429c2113296';
export const COUPLED_SERVER_TREE = 'e91d587de651c89840192104ffd83e61f1cee608';

let loaded: ReturnType<typeof loadServer> | undefined;
async function loadServer() {
  const root = process.env.COLDHARVEST_TEST_SERVER_ROOT;
  if (!root || !path.isAbsolute(root))
    throw new Error('Set COLDHARVEST_TEST_SERVER_ROOT to a disposable built checkout of the pinned server commit.');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (
    git('rev-parse', 'HEAD') !== COUPLED_SERVER_COMMIT ||
    git('rev-parse', 'HEAD^{tree}') !== COUPLED_SERVER_TREE ||
    git('status', '--porcelain', '--untracked-files=no')
  )
    throw new Error('Coupled qualification requires the clean pinned server commit.');
  const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
  const [db, mongo, config, api, participants, policies, profiles, command, connection] = await Promise.all([
    load('packages/db/dist/index.js'),
    load('scripts/mongo.mts'),
    load('apps/api/src/config.ts'),
    load('apps/api/src/app.ts'),
    load('tests/helpers/db-fixtures.mts'),
    load('tests/helpers/local-fixtures.mts'),
    load('tests/helpers/local-profiles.mts'),
    load('scripts/command.mts'),
    load('apps/api/src/mongo.ts'),
  ]);
  return {
    root,
    db,
    ...mongo,
    ...config,
    ...api,
    ...participants,
    ...policies,
    ...profiles,
    // Current client fixtures issue the current policy. Compatibility cases opt into a legacy pin.
    publishSyntheticNextPolicy: (
      store: any,
      revision?: string,
      computation?: { openai: boolean; anthropic: boolean },
      reliability: boolean | 'compact' | 'target' | 'v7' | 'v8' | 'v9' = true
    ) => profiles.publishSyntheticNextPolicy(store, revision, computation, reliability),
    ...command,
    ...connection,
  };
}
export const coupledServer = () => (loaded ??= loadServer());

// Server #50 B04b with its first live-gate amendments (the resolver's task input lists the selectable fields,
// and its prompt says that no offered match means a new target) and the B05 importer (launch migrations 0005
// and 0006, and what the launch service needed to read imported targets), and the B07 and B08 tests of stored settings
// revisions and of `wait` (test files only), plus B09 read-only observation reporting, explicit operator
// policy publication and the launch/owner handoff, followed by the B10 importer privacy/history,
// ranked-peer isolation and final late-observation corrections, then the B11 cutover fixes (importer field slugs,
// launch migration 0007 and the audited operator-role command), B12a (the novelty instruction defines an
// unresolved lead; the Claude Code screen/resolver route is staged at medium effort) and B12b (launch migration 0008,
// the per-provider source access registry, given to lead-reporting tasks in their server-built context; only a
// refused full text blocks a source, never a temporary failure), then #67 H08 (a target with a proof on record is
// refused as `catalog_prior_resolved`, and `target` completes a catalog target that is not ready for a solve into
// its next version; resolver instruction target-resolution-v5).
// Then #67 H05 cut go-v2.2 (sources identified by a stated DOI or arXiv ID, `blocked_everywhere` exclusions,
// `relatedTargets`, three source-access repairs; the export is `f9e5fa5`, see `vendor/contracts-source-go-v2.2.json`), and
// #67 H06 related near-duplicate targets. Server #68 hardens resolver/catalog matching
// and the launch policy while retaining go-v2.2. Server #69 adds the go-v2.3 contract and migration 0009 for post-solve novelty.
// #70 uses go-v2.5 and migration 0010. #71 adds go-v2.6 and migration 0011.
// #75 adds dedicated go-v2.8 publication routes. #79 adds go-v2.9 solve scratch limits.
// #83 adds refutation research and #76 adds exact standing-record screening and outcomes. #92 adds go-v2.13
// ranked candidate titles. #93 adds migration 0018 and go-v2.14 seed inventory menus. Client #157 moves it to server
// main: the registry offers website disciplines, and a GO ranks only the seed inventory (no internet fallback); the
// launch fixture seeds a synthetic inventory. Client-go J moves it to a66ae7b, where a standalone development login's
// own session claims this install's guest. Client-go Q4/E/S move it to bc871cd, which serves go-v2.25; K3 moves it
// to b966230, which serves go-v2.28; N2b moves it to e505de5, which serves go-v2.29; E2 to b94f074, which serves go-v2.35; N3/R2 to 81daee9, which serves go-v2.37; HW-C to 8c960c5, which serves go-v2.39; HW-C2 to 02c85ca, which serves go-v2.40; VF to ec41c42, which serves go-v2.43; U3 to ddb4c40, which serves go-v2.44; helpers to 339c908, which serves go-v2.48; RC1 to 024705c, which serves go-v2.50; the MVP gate to ff70e5f, which recommends go-v2.50; catalog-claim to c10fe00, which serves go-v2.52; stage estimates to b602652, which serves go-v2.53; maintenance and model access to dd46a41, which serves go-v2.55; Lean discipline to abb8fab, which serves go-v2.56; fidelity labels to 41378bb, which serves go-v2.57; novelty on GPT-6.1 Terra to b1c9e3e, which serves go-v2.57; #189 subfield selection to 0ca0e92, which serves go-v2.58. The suites use separate pins; 0.1.15 to 36645eb, which serves go-v2.59 (shared run history); #192 to 56ee708, which serves go-v2.60 (a solve run without computation where the sandbox cannot start); #192 to e2d0353, which serves go-v2.61 (the non-interactive switch); #192 W8 to 6eb33a1, which serves go-v2.62 (session revoke); #192 to 113fc24, which serves go-v2.63 (a subset of the saved providers); W8k to c9b9b1e, which serves go-v2.64 (known results); and 0.1.23 to 2e9d94c, the interim deploy, which serves the same go-v2.64 contract.
// The slot tests pinned the reconciled server 106b648 (go-v2.65), then the deploy target fdf6b51 (go-v2.67: the verify
// hint, the blind check's stop cause and the helper A/B test), then the deploy target ee24186, which serves go-v2.68
// (assisted runs marked by the server) and still accepts go-v2.65 sessions. 0.1.25 moved it to fa71099, the hosted
// server then (ee24186 with policy v34 and website changes), and then to 0d047a6, the next hosted deploy (the seed's
// list of recorded known results and a standing admin correction); the contracts are unchanged throughout. #193
// moves it to 2231546, which serves go-v2.70 (go-v2.69's solve-only route, refusal record and fallback, and the judge
// that compares in the claim's direction).
// Then to 61c7887, which serves go-v2.72 (go-v2.71's solve-only route as one lane beside another provider's, and
// go-v2.72's `stronger` label for a statement whose only checklist issue is the hypotheses it drops).
// Then to 3a3f69f, which serves go-v2.73 (upload chunks may travel compressed).
// Then to 26dbe5b, which serves go-v2.74 (`ch verify` runs a Claude check on Opus 5.6, and a step it declines on Fable 5.2).
// Then to f2cc6e6, the same contract and API: the run page names the declined step.
// Then to 3c9fefc, which serves go-v2.75 (a novelty check of another participant's public result, credited to its checker).
// Then to ca1ad33, which serves go-v2.76 (the public record of each paper a novelty check read, and a page's earlier
// proof refusing publication).
// Then to 553ead5, which serves go-v2.77 (a verify step capped at the output limit done once more one effort lower).
// Then to f6c89db, which serves go-v2.78 (a go in an owner-only numbered slot, and a re-review approved by its
// counting label).
// Then to 4d4ba75, which serves go-v2.79 (each request served under the revision the client names, so an updated client
// keeps its sign-in).
// Then to 9d31860, which serves go-v2.81 (a novelty check may read a paper a person supplies, go-v2.80; a statement
// review asks whether what the run's claim implies follows, so a disproof is asked about the negation), as exported from
// 7effe83.
// Then to f53a54d for go-v2.82, same-run refusal fallback, account run slots and the ordinary confirmation model.
// Then to cb70915 for go-v2.83: the newest release's own header, the version of each check and resume, claimed problems.
export const LAUNCH_SERVER_COMMIT = 'cb709155efb563f55c4a71b743e800b1330ccea7';
export const LAUNCH_SERVER_TREE = 'ca8b60c76a60534d7abbecdbecb7dc40f9d3e8b0';
let launchLoaded: ReturnType<typeof loadLaunchServer> | undefined;
async function loadLaunchServer() {
  const root = process.env.COLDHARVEST_TEST_SERVER_ROOT;
  if (!root || !path.isAbsolute(root))
    throw new Error('Set COLDHARVEST_TEST_SERVER_ROOT to a disposable built checkout of the pinned server commit.');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (
    git('rev-parse', 'HEAD') !== LAUNCH_SERVER_COMMIT ||
    git('rev-parse', 'HEAD^{tree}') !== LAUNCH_SERVER_TREE ||
    git('status', '--porcelain', '--untracked-files=no')
  )
    throw new Error(
      'Coupled launch tests require the clean pinned launch server commit (test/helpers/coupled-server.mts).'
    );
  const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
  const [
    mongo,
    connection,
    config,
    api,
    command,
    target,
    migrations,
    store,
    policies,
    fixtures,
    website,
    accounts,
    launcher,
    inventory,
    menu,
    disciplines,
  ] = await Promise.all([
    load('scripts/mongo.mts'),
    load('apps/api/src/mongo.ts'),
    load('apps/api/src/config.ts'),
    load('apps/api/src/app.ts'),
    load('scripts/command.mts'),
    load('packages/db/src/launch/target.ts'),
    load('packages/db/src/launch/migrations.ts'),
    load('packages/db/src/launch/store.ts'),
    load('packages/db/src/launch/policies.ts'),
    load('tests/helpers/launch-fixtures.mts'),
    load('apps/api/src/website/config.ts'),
    load('packages/db/src/accounts/index.ts'),
    load('scripts/website.mts'),
    load('tests/helpers/inventory-fixtures.mts'),
    load('packages/db/src/launch/inventory-menu.ts'),
    load('packages/db/src/launch/discipline-fields.ts'),
  ]);
  return {
    root,
    ...mongo,
    ...connection,
    ...config,
    ...api,
    ...command,
    ...target,
    ...migrations,
    ...store,
    ...policies,
    ...fixtures,
    inventoryContent: inventory.inventoryContent,
    inventoryPart: inventory.inventoryPart,
    inventoryCandidate: menu.inventoryCandidate,
    // Migration 0049's thirty disciplines, which every fresh launch database registers as active root fields.
    disciplineFields: disciplines.disciplineFields as readonly (readonly [key: string, label: string])[],
    readWebsiteConfig: website.readWebsiteConfig,
    stackEnvironment: launcher.stackEnvironment,
    openWebsite: accounts.openWebsite,
    createOnboarding: accounts.createOnboarding,
    completeOnboarding: accounts.completeOnboarding,
    authenticateWebSession: accounts.authenticateWebSession,
    reviewCliAuthorization: accounts.reviewCliAuthorization,
  };
}
export const launchServer = () => (launchLoaded ??= loadLaunchServer());
/** The server tooling the shared Mongo fixture needs, from whichever suite this run selected. */
export const fixtureServer = () => (process.env.COLDHARVEST_TEST_SUITE === 'launch' ? launchServer() : coupledServer());
