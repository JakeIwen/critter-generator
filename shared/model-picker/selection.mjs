// Exact-choice admission and sign-in vocabulary shared by apps that offer
// subscription-backed model pickers. Zero dependencies, no I/O, browser-safe.
// Apps translate their own discovery records into rows; nothing here reads
// accounts, credentials, files or the network.

const ROUTES = Object.freeze({ claude: 'claude-subscription', codex: 'codex-subscription' });
const SIGN_IN_LABELS = Object.freeze({
  'claude-subscription': 'Claude subscription sign-in',
  'codex-subscription': 'Codex via ChatGPT sign-in',
});

export const signInNotice = 'API grants do not apply to these sign-ins. Plan limits apply. Your account can bill Codex credits or Claude extra usage if enabled; this app cannot see or stop those charges.';

const known = (table, key) => typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : null;

export const subscriptionRoute = provider => known(ROUTES, provider);
export const signInLabel = route => known(SIGN_IN_LABELS, route);

const isEffort = value => value === null || (typeof value === 'string' && value !== '');
const isRow = row => row !== null && typeof row === 'object'
  && signInLabel(row.route) !== null
  && typeof row.model === 'string' && row.model !== ''
  && Array.isArray(row.efforts) && row.efforts.every(isEffort);
const isChoice = choice => choice !== null && typeof choice === 'object'
  && signInLabel(choice.route) !== null
  && typeof choice.model === 'string' && choice.model !== ''
  && isEffort(choice.effort);

const fail = code => ({ ok: false, code });

/**
 * Resolve exactly the route, model and effort chosen, never a substitute.
 * Codes: invalid (malformed or unknown-route choice or rows), missing (no row),
 * ambiguous (duplicate route/model rows), unavailable (row carries a reason),
 * effort (row does not offer that effort).
 */
export function resolveExactChoice(choice, rows) {
  if (!isChoice(choice) || !Array.isArray(rows)) return fail('invalid');
  // Count identity matches before judging them, so a malformed exact entry is refused rather than
  // skipped in favour of a different valid duplicate.
  const matches = rows.filter(row => row !== null && typeof row === 'object' && row.route === choice.route && row.model === choice.model);
  if (matches.length === 0) return fail('missing');
  if (matches.length > 1) return fail('ambiguous');
  const [row] = matches;
  if (!isRow(row)) return fail('invalid');
  if (row.unavailableReason != null) return fail('unavailable');
  if (!row.efforts.includes(choice.effort)) return fail('effort');
  return { ok: true, row };
}

/** The sole value matching, or null for none or several: never a first-match guess. */
export function uniqueModelMatch(models, matches) {
  if (!Array.isArray(models) || typeof matches !== 'function') return null;
  const found = models.filter(model => matches(model));
  return found.length === 1 ? found[0] : null;
}

/** Headless option for a row: the app renders it; the label names the actual sign-in lane. Null for an unsupported row. */
export function pickerOption(row, modelLabel) {
  if (!isRow(row)) return null;
  if (typeof modelLabel !== 'string' || modelLabel === '') modelLabel = row.model;
  return { route: row.route, model: row.model, label: `${modelLabel} · ${signInLabel(row.route)}`,
    disabled: row.unavailableReason != null, reason: row.unavailableReason ?? null };
}
