// Admission proof that a Claude Agent SDK account is a first-party subscription
// sign-in. Pure: takes the SDK's accountInfo() record, returns why it is not
// proven or null. Mirrors how the CLI builds accountInfo(): `apiProvider` is
// always set and the other fields only on "firstParty". A subscription's
// long-lived OAuth token reports that token source and no plan; a claude.ai
// subscriber reports "Claude <plan>" and no token source; when the CLI cannot
// tell the plan it says "Claude API". Plan names are not a list this rule can
// keep, so every named plan is a subscription and only that fallback is not.
//
// Any field showing per-call billing, another provider or something
// unrecognized refuses before a plan or token can admit the session. Reasons
// are fixed text: only allowlisted token-source names are ever echoed, never
// raw account values, so they are safe to show and trace.

export const CLAUDE_ACCOUNT_STATES = Object.freeze({ SIGNED_OUT: 'signed-out', NOT_SUBSCRIPTION: 'not-subscription' });

const SUBSCRIPTION_PLAN = /^Claude (?!API$)\S/;
const SUBSCRIPTION_TOKEN_SOURCES = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR']);
const PER_CALL_TOKEN_SOURCES = new Set(['ANTHROPIC_AUTH_TOKEN', 'apiKeyHelper']);
const NO_TOKEN = 'none';
const SIGNED_OUT_REASON = 'Claude is not signed in on this host.';

const absent = value => value === undefined || value === null;
const refused = reason => ({ state: CLAUDE_ACCOUNT_STATES.NOT_SUBSCRIPTION, reason });
const unconfirmed = detail =>
  refused(`Claude's sign-in could not be confirmed as a subscription: ${detail}. Nothing is sent until it can.`);

function tokenOf(source) {
  if (absent(source)) return { kind: 'absent' };
  if (source === NO_TOKEN) return { kind: 'none' };
  if (typeof source === 'string' && SUBSCRIPTION_TOKEN_SOURCES.has(source)) return { kind: 'subscription' };
  if (typeof source === 'string' && PER_CALL_TOKEN_SOURCES.has(source)) return { kind: 'per-call', name: source };
  return { kind: 'unrecognized' };
}

function planOf(label) {
  if (absent(label)) return 'absent';
  return typeof label === 'string' && SUBSCRIPTION_PLAN.test(label) ? 'named' : 'unrecognized';
}

export function claudeSubscriptionProblem(account) {
  if (account === null || typeof account !== 'object') return unconfirmed('it reported no account');
  const { apiProvider: provider } = account;
  if (absent(provider)) return unconfirmed('it did not report its API provider');
  if (provider !== 'firstParty') return refused('Claude is configured for another API provider, not a subscription sign-in.');
  if (!absent(account.apiKeySource)) return refused('Claude is using API-key billing, not a subscription sign-in.');

  const token = tokenOf(account.tokenSource);
  const plan = planOf(account.subscriptionType);
  if (token.kind === 'per-call') return refused(`Claude is using ${token.name} credentials, not a subscription sign-in.`);
  if (token.kind === 'unrecognized') return unconfirmed('it reported an unrecognized token source');
  if (plan === 'unrecognized') return unconfirmed('it reported an unrecognized plan');
  if (token.kind === 'none') {
    return plan === 'absent'
      ? { state: CLAUDE_ACCOUNT_STATES.SIGNED_OUT, reason: SIGNED_OUT_REASON }
      : unconfirmed('it reported a plan with no credential');
  }
  if (token.kind === 'subscription' || plan === 'named') return null;
  return { state: CLAUDE_ACCOUNT_STATES.SIGNED_OUT, reason: SIGNED_OUT_REASON };
}
