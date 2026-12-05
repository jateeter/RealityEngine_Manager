/** Enforce TLS on E2E-facing origins even when CI supplies a plaintext URL. */
export function httpsUrl(value: string): string {
  const url = new URL(value);
  return url.protocol === 'http:' ? value.replace(/^http:/i, 'https:') : value;
}
