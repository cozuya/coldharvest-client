// #157: what a signed-out first run says before it starts as a guest.

/** The launch contribution policy, recorded as accepted under `LAUNCH_CONTRIBUTION_VERSION`. */
const contribution = [
  'Research uses your selected subscription or API access.',
  'Everything a run uses and produces is archived and public by default: its exact prompts and model inputs, any hint or target description you type, findings, ratings, and partial or failed results with their files (the website does not show the prompts ColdHarvest supplies).',
  'Your provider credentials stay on this machine, and no credential is ever uploaded as research.',
];
export const LAUNCH_CONTRIBUTION_NOTICE = contribution.join(' ');

/**
 * #157: the one screen a signed-out first run shows before it starts as a guest. It folds in the whole contribution
 * policy, so continuing accepts it. From npm it names both ways to sign in, the same however this CLI was launched;
 * `coldharvest login` works after a global install whether or not the optional `ch` shortcut was made. #179: a
 * standalone archive carries its own Node.js and may run where there is no npm, so it names its own command (`name`).
 */
export const anonymousNotice = (standalone = false, name = 'coldharvest') =>
  `Your runs are public.\nUntil you sign in they are shown as "anonymous": create an account at coldharvest.io, then run ${standalone ? `\`${name} login\`` : '\`npx coldharvest login\` (or \`coldharvest login\` after \`npm install -g coldharvest\`)'}.

${contribution.join('\n\n')}

By continuing, you accept the Terms of Use at coldharvest.io/terms and the Privacy Policy at coldharvest.io/privacy.`;
export const ANONYMOUS_NOTICE = anonymousNotice();

// The Terms version continuing past the notice accepts is the build's: `termsVersion` in src/profile.ts.
