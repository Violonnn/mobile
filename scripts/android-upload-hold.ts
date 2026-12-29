import assert from 'node:assert/strict';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createServer, request, type ServerResponse } from 'node:http';
import { join } from 'node:path';

const directory = process.argv[2];
const owner = process.env.PHASE2_RESIDENT_A_ID;
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
assert.ok(process.env.GITHUB_ACTIONS === 'true' && directory && owner &&
  new RegExp('^' + uuid + '$').test(owner), 'Use the disposable Android CI fixtures');

const uploadPrefix = '/storage/v1/object/report-media/';
const fixturePath = new RegExp('^' + uploadPrefix + '(' + owner + '/' + uuid + '/' + uuid + ')' +
  '/(original|display|thumbnail)\\.jpg$');
const journal = join(directory, 'events');
const reject = join(directory, 'reject');
const release = join(directory, 'release');
let photoDirectory: string | undefined;

type FixtureEvent =
  | 'upload' | 'interrupted' | 'client-cancelled' | 'hold-timeout' | 'unexpected-upload'
  | 'create' | 'delivered' | `create-status ${number}`;

function record(event: FixtureEvent) {
  appendFileSync(journal, event + '\n', { mode: 0o600 });
}

function unavailable(response: ServerResponse) {
  response.writeHead(503, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ statusCode: '503', message: 'Upload timed out' }));
}

const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (incoming, outgoing) => {
  const path = incoming.url ?? '/';
  incoming.on('error', () => outgoing.destroy());
  if (incoming.method === 'POST' && path.startsWith(uploadPrefix)) {
    const match = fixturePath.exec(path);
    if (!match || (photoDirectory ? match[1] !== photoDirectory : match[2] !== 'original')) {
      record('unexpected-upload');
      incoming.resume();
      unavailable(outgoing);
      return;
    }

    record('upload');
    const first = !photoDirectory;
    if (first) {
      photoDirectory = match[1];
      writeFileSync(join(directory, 'photo-directory'), photoDirectory, { flag: 'wx', mode: 0o600 });
    }
    if (!existsSync(release)) {
      incoming.resume();
      if (!first) {
        unavailable(outgoing);
        return;
      }
      // Wait for B to sign in. The timeout and close handler bound the stalled request.
      const interval = setInterval(() => {
        if (!existsSync(reject)) return;
        clearHold();
        outgoing.once('finish', () => record('interrupted'));
        unavailable(outgoing);
      }, 100);
      // The runner caps the entire account-switch stage at 200 seconds.
      const deadline = setTimeout(() => {
        record('hold-timeout');
        unavailable(outgoing);
      }, 210_000);
      const clearHold = () => {
        clearInterval(interval);
        clearTimeout(deadline);
      };
      outgoing.once('finish', clearHold);
      outgoing.once('close', () => {
        clearHold();
        if (!outgoing.writableFinished) record('client-cancelled');
      });
      return;
    }
  }

  const isCreate = incoming.method === 'POST' && path === '/functions/v1/create-report';
  if (isCreate) record('create');
  const upstream = request({
    hostname: '127.0.0.1',
    port: 54321,
    path,
    method: incoming.method,
    headers: incoming.headers,
    signal: AbortSignal.timeout(35_000),
  }, (result) => {
    if (isCreate && result.statusCode) {
      record(`create-status ${result.statusCode}`);
      if (result.statusCode >= 200 && result.statusCode < 300) record('delivered');
    }
    outgoing.writeHead(result.statusCode ?? 502, result.headers);
    result.on('error', () => outgoing.destroy());
    result.pipe(outgoing);
  });
  upstream.on('error', () => {
    if (outgoing.destroyed) return;
    if (outgoing.headersSent) outgoing.destroy();
    else unavailable(outgoing);
  });
  outgoing.once('close', () => {
    if (!outgoing.writableFinished) upstream.destroy();
  });
  incoming.pipe(upstream);
});

server.on('error', () => {
  console.error('The Android upload fixture could not bind its loopback port.');
  process.exitCode = 1;
});
server.listen(54329, '127.0.0.1', () => writeFileSync(join(directory, 'ready'), '', { flag: 'wx' }));
