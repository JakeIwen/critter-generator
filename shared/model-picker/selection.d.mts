export type SubscriptionRoute = 'claude-subscription' | 'codex-subscription';
export type ExactChoice = { route: string; model: string; effort: string | null };
export type PickerRow = { route: string; model: string; efforts: (string | null)[]; unavailableReason?: string | null };
export type ResolveFailure = 'invalid' | 'unavailable' | 'ambiguous' | 'missing' | 'effort';
export type ResolveResult<Row extends PickerRow = PickerRow> =
  | { ok: true; row: Row }
  | { ok: false; code: ResolveFailure };
export type PickerOption = { route: string; model: string; label: string; disabled: boolean; reason: string | null };

export const signInNotice: string;
export function subscriptionRoute(provider: unknown): SubscriptionRoute | null;
export function signInLabel(route: unknown): 'Claude subscription sign-in' | 'Codex via ChatGPT sign-in' | null;
export function resolveExactChoice<Row extends PickerRow = PickerRow>(choice: unknown, rows: unknown): ResolveResult<Row>;
export function uniqueModelMatch<T>(models: readonly T[], matches: (model: T) => boolean): T | null;
export function pickerOption(row: unknown, modelLabel?: string): PickerOption | null;
