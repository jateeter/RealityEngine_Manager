/** Cancellable SSE connection, reconnect timer and stall watchdog for one instance. */
import http from 'http';
import https from 'https';
import { existsSync, readFileSync } from 'fs';
import { agentFor } from './laneTls.js';
import { parseStepFrame } from './reStepStream.js';
import type { OpenStream } from './instanceStreams.js';

export const openInstanceStepStream: OpenStream = (target, emit) => {
  let stopped = false;
  let generation = 0;
  let request: http.ClientRequest | null = null;
  let reconnect: NodeJS.Timeout | null = null;
  let watchdog: NodeJS.Timeout | null = null;
  const disconnect = () => {
    if (watchdog) clearInterval(watchdog); watchdog = null;
    request?.destroy(); request = null;
  };
  const connect = () => {
    if (stopped) return;
    const current = ++generation; disconnect();
    const valid = () => !stopped && generation === current;
    const retry = (delay: number) => {
      if (!valid() || reconnect) return;
      // Retire this connection before reconnecting; late frames are refused.
      ++generation; disconnect();
      reconnect = setTimeout(() => { reconnect = null; connect(); }, delay);
    };
    const url = new URL(`${target.re_url}/api/engine/stream`);
    const transport = url.protocol === 'https:' ? https : http;
    const caPath = process.env.NODE_EXTRA_CA_CERTS;
    const req = transport.get({
      hostname: url.hostname, port: url.port || (url.protocol === 'https:' ? 443 : 80), path: url.pathname,
      headers: { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' }, timeout: 0,
      ...(agentFor(url) ? { agent: agentFor(url) } : url.protocol === 'https:' && caPath && existsSync(caPath) ? { ca: readFileSync(caPath) } : {}),
    }, res => {
      if (!valid()) { res.resume(); return; }
      if (res.statusCode !== 200) { res.resume(); retry(3000); return; }
      let lastByteAt = Date.now(); let buffer = '';
      watchdog = setInterval(() => { if (Date.now() - lastByteAt > 45000) retry(2000); }, 15000);
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        if (!valid()) return;
        lastByteAt = Date.now(); buffer += chunk;
        const lines = buffer.split('\n'); buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!valid()) return;
          if (!line.startsWith('data:')) continue;
          const step = parseStepFrame(line.slice(5).trimStart());
          if (step) emit({ type: 'perceptual-simulation-stepped', step, engineId: target.id,
            data: { activeMachineIds: Object.keys(step.machineResults ?? {}) }, timestamp: Date.now() });
        }
      });
      res.on('close', () => retry(2000)); res.on('end', () => retry(2000)); res.on('error', () => retry(2000));
    });
    request = req; req.on('error', () => retry(3000));
  };
  connect();
  return () => { stopped = true; ++generation; if (reconnect) clearTimeout(reconnect); reconnect = null; disconnect(); };
};
