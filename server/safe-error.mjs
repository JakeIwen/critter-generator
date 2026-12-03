// Error text shown to users or saved in traces never carries API keys or bearer tokens.
const redactText = text => text.replace(/\bsk-[\w-]+/g, '[redacted]').replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]');

export const safeError = error => redactText(String(error?.message || error)).slice(0, 900);

/** Structured provider diagnostics saved whole in traces, with every string redacted and nothing truncated. */
export function redactCredentials(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactCredentials);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactCredentials(item)]));
  }
  return value;
}
