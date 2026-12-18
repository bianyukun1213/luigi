/**
 * Best-effort scrub of credential-shaped text from an avatar diagnostic.
 *
 * Both the storage adapter's wrapped upload error and the worker's persisted
 * failure text go through this one helper: exact configured secrets first
 * (longest first so a secret containing another is fully removed), then the
 * credential-shaped fragments a transport or SDK error may echo. The result is
 * bounded so one failure cannot grow a job row without limit.
 */
export function scrubCredentialText(
  message: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let scrubbed = message;
  const sorted = secrets
    .filter((secret): secret is string => typeof secret === 'string' && secret !== '')
    .sort((left, right) => right.length - left.length);
  for (const secret of sorted) {
    scrubbed = scrubbed.split(secret).join('[redacted]');
  }
  scrubbed = scrubbed
    .replace(/authorization\s*[:=]\s*[^\r\n]+/gi, 'authorization: [redacted]')
    .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/Credential=[^,\s]+/gi, 'Credential=[redacted]')
    .replace(/Signature=[0-9a-f]+/gi, 'Signature=[redacted]');
  return scrubbed.length > 500 ? `${scrubbed.slice(0, 500)}…` : scrubbed;
}
