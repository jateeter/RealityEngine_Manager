import { createInterface } from 'node:readline';
import type { AcsGuardianEndpoint } from './endpoint.js';

/**
 * Line-delimited JSON-RPC 2.0 stdio transport for the ACS Guardian (#385).
 */
export async function runAcsStdio(
  endpoint: AcsGuardianEndpoint,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const response = await endpoint.handleRawJson(trimmed);
    output.write(`${JSON.stringify(response)}\n`);
  }
}
