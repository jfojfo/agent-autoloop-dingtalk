// A refusal the sender is told about as it stands: the message is answered and not retried.
export class Rejected extends Error {}
// A 4xx other than timeout or rate limit: retrying cannot help.
export function isRefusal(error: unknown) {
  const status = Number((error as any)?.status);
  return status >= 400 && status < 500 && ![408, 429].includes(status);
}
