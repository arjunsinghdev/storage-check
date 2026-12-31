// Runs start.js and finish.js the way GitHub does, against a server the job already runs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const FILES = ['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY'];
const src = join(import.meta.dirname, '../src');

// Says yes to everything, and never answers a DELETE.
const server = http.createServer((request, response) => request.resume().on('end', () => request.method === 'DELETE' || response.end()));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => {
  server.close();
  server.closeAllConnections();
});

async function freePort() {
  const probe = net.createServer().listen(0);
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

async function run(script, environment) {
  const child = spawn(process.execPath, [join(src, script)], { env: { ...process.env, ...environment }, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', (text) => (output += text));
  const [code] = await once(child, 'close');
  return { code, output };
}

// Returns what finish.js printed, after `use` has sent its requests to the recorder.
async function job(inputs, use) {
  const folder = mkdtempSync(join(tmpdir(), 'storage-check-test-'));
  const files = Object.fromEntries(FILES.map((name) => [name, join(folder, name)]));
  for (const file of Object.values(files)) writeFileSync(file, '');
  const port = await freePort();
  const environment = { ...files, RUNNER_TEMP: folder, INPUT_TARGET: `http://localhost:${server.address().port}`, INPUT_PORT: String(port), ...inputs };
  const start = await run('start.js', environment);
  assert.equal(start.code, 0, start.output);
  await use(port);
  const state = [...readFileSync(files.GITHUB_STATE, 'utf8').matchAll(/^(.+)<<(.+)\n([\s\S]*?)\n\2$/gm)].map(([, name, , value]) => [`STATE_${name}`, value]);
  const end = await run('finish.js', { ...environment, ...Object.fromEntries(state) });
  return { ...end, summary: readFileSync(files.GITHUB_STEP_SUMMARY, 'utf8'), variables: readFileSync(files.GITHUB_ENV, 'utf8') };
}

const lock = (port) => fetch(`http://127.0.0.1:${port}/b/lock`, { method: 'PUT', body: 'x', headers: { 'If-None-Match': '*', Connection: 'close' } });
const strict = { 'INPUT_FAIL-ON-IGNORED': 'true' };

test('reports a lock that was taken twice, and fails the job only if asked', async () => {
  const twice = async (port) => {
    await lock(port);
    await lock(port);
  };
  const [relaxed, failed] = await Promise.all([job({}, twice), job(strict, twice)]);
  assert.equal(relaxed.code, 0);
  assert.match(relaxed.output, /^::warning title=.* ignored a condition/m);
  assert.match(relaxed.summary, /ignored 1 time/);
  assert.match(relaxed.variables, /^AWS_ENDPOINT_URL<</);
  assert.equal(failed.code, 1);
  assert.match(failed.output, /^::error title=.* ignored a condition/m);
});

test('does not pass a strict job when it could not check', async () => {
  const { code, output } = await job(strict, async (port) => {
    await lock(port);
    await assert.rejects(fetch(`https://127.0.0.1:${port}/`));
  });
  assert.equal(code, 1);
  assert.match(output, /^::error title=Ignored conditions were not checked/m);
});

// Windows ends a process without telling it first, so this only works on Linux and Mac.
test('notes a request that is still waiting when the job ends', { skip: process.platform === 'win32' }, async () => {
  let waiting;
  const { code, summary } = await job(strict, async (port) => {
    await lock(port);
    waiting = fetch(`http://127.0.0.1:${port}/b/lock`, { method: 'DELETE' }).catch(() => {});
    await new Promise((done) => setTimeout(done, 200));
    await lock(port); // correct: the server may have deleted the file
  });
  await waiting;
  assert.equal(code, 0, summary);
  assert.match(summary, /still waiting for the answer when the job ended/);
});
