export type ClaudeAccountState = 'signed-out' | 'not-subscription';
export type ClaudeAccountProblem = { state: ClaudeAccountState; reason: string };
export const CLAUDE_ACCOUNT_STATES: Readonly<{ SIGNED_OUT: 'signed-out'; NOT_SUBSCRIPTION: 'not-subscription' }>;
export function claudeSubscriptionProblem(account: unknown): ClaudeAccountProblem | null;
