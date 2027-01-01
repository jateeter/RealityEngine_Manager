// A stand-in ladybird-driver for driver-lifecycle.ladybird.ts: it takes the
// real driver's flags, records its pid and profile, and misbehaves as
// FAKE_LB_MODE says. It never launches a browser.
import fs from 'node:fs';
import http from 'node:http';

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const mode = process.env.FAKE_LB_MODE ?? 'ok';
if (process.env.FAKE_LB_RECORD) {
  fs.writeFileSync(process.env.FAKE_LB_RECORD, JSON.stringify({ pid: process.pid, profile: arg('--profile-path') }));
}
if (mode === 'silent') setInterval(() => {}, 1_000); // never says Listening
else {
  const reply = (res, status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ value }));
  };
  http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/session') {
      if (mode === 'session-500') return reply(res, 500, { error: 'session not created', message: 'fixture' });
      if (mode === 'session-malformed') return reply(res, 200, { capabilities: {} });
      return reply(res, 200, { sessionId: 'fake', capabilities: { browserVersion: 'fake-1' } });
    }
    if (mode === 'hang') return; // accepts every command and never answers
    if (req.method === 'DELETE') return reply(res, 200, null);
    return reply(res, 200, []);
  }).listen(Number(arg('--port')), arg('--listen-address'), () => {
    console.log(`Listening on ${arg('--listen-address')}:${arg('--port')}`);
  });
}
