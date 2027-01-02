// Runs start.js and finish.js the way GitHub does, against a server the job already runs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  await use(port, files);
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

test('does not pass a strict job when the tests never reached the recorder', async () => {
  const { code, output } = await job(strict, async () => {});
  assert.equal(code, 1);
  assert.match(output, /^::error title=.* was not tested/m);
});

test('does not pass a strict job when the server answered nothing', async (t) => {
  const gone = http.createServer((request, response) => response.end());
  await once(gone.listen(0, '127.0.0.1'), 'listening');
  const { code, output, summary } = await job({ ...strict, INPUT_TARGET: `http://localhost:${gone.address().port}` }, async (port) => {
    gone.close();
    gone.closeAllConnections();
    await assert.rejects(lock(port));
  });
  assert.equal(code, 1);
  assert.match(output, /^::error title=.* was not tested/m);
  assert.match(summary, /answered none of these requests/);
});

test('the recorder does not keep the token that GitHub gives to actions', { skip: process.platform !== 'linux' }, async () => {
  await job({ ACTIONS_RUNTIME_TOKEN: 'only-for-actions', RUNNER_TRACKING_ID: 'kept' }, async (port, files) => {
    const [, pid] = readFileSync(files.GITHUB_STATE, 'utf8').match(/^recorder<<.+\n(\d+)$/m);
    const environment = readFileSync(`/proc/${pid}/environ`, 'utf8');
    assert.match(environment, /RUNNER_TRACKING_ID=kept/); // GitHub finds leftover processes by it
    assert.doesNotMatch(environment, /only-for-actions/);
  });
});

test('a log that cannot be written does not cut off the tests', { timeout: 20_000 }, async () => {
  const full = join(mkdtempSync(join(tmpdir(), 'storage-check-test-')), 'full'); // while this file exists, the recorder's disk is full
  const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const real = fs.writeSync;
    fs.writeSync = (...rest) => {
      if (process.argv[1]?.endsWith('recorder.js') && fs.existsSync(process.env.FULL_DISK)) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      return real(...rest);
    };
    syncBuiltinESMExports();`;
  const answers = [];
  const { code, output } = await job({ ...strict, FULL_DISK: full, NODE_OPTIONS: `--import "data:text/javascript,${encodeURIComponent(preload)}"` }, async (port) => {
    const ask = async (key) => answers.push(await fetch(`http://127.0.0.1:${port}/b/${key}`, { method: 'PUT', body: 'x', headers: { Connection: 'close' } }).then(({ status }) => status, (error) => error.cause?.code));
    await ask('before');
    writeFileSync(full, '');
    await ask('during');
    rmSync(full);
    await ask('after');
  });
  assert.deepEqual(answers, [200, 200, 200]);
  assert.equal(code, 1, output); // a request is missing from the recording, so a strict job can't rely on it
});

test('does not pass a strict job when the recording is damaged or stopped early', { timeout: 20_000 }, async () => {
  const save = (begin) => JSON.stringify({ method: 'PUT', host: 'h', path: '/b/lock', query: [], options: [], 'if-none-match': '*', begin, status: 200, end: begin + 1 });
  const finish = async (recording, alive) => {
    const folder = mkdtempSync(join(tmpdir(), 'storage-check-test-'));
    const summary = join(folder, 'summary');
    writeFileSync(summary, '');
    writeFileSync(join(folder, 'recorder-errors.txt'), '');
    writeFileSync(join(folder, 'requests.jsonl'), recording);
    const recorder = spawn(process.execPath, ['-e', alive ? 'setTimeout(() => {}, 30_000)' : ''], { stdio: 'ignore' });
    if (!alive) await once(recorder, 'exit');
    const end = await run('finish.js', { ...strict, GITHUB_STEP_SUMMARY: summary, STATE_folder: folder, STATE_title: 'server', STATE_recorder: String(recorder.pid) });
    return { ...end, summary: readFileSync(summary, 'utf8') };
  };
  const damaged = await finish(`${save(1)}\n${save(3)}\n{"method":"PU`, true); // the lock was taken twice, and the last line is cut short
  const stopped = await finish(`${save(1)}\n`, false);
  assert.deepEqual([damaged.code, stopped.code], [1, 1]);
  assert.match(stopped.output, /The recorder stopped before the end/);
  assert.doesNotMatch(stopped.summary, /No ignored condition/);
});

for (const [how, last] of [['crashed', ''], ['was ended by a test', '{"finished":true}\n']]) test(`notices a recorder that ${how}, even when signals to it succeed`, { skip: process.platform === 'win32' }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'storage-check-test-'));
  const summary = join(folder, 'summary');
  writeFileSync(summary, '');
  writeFileSync(join(folder, 'recorder-errors.txt'), 'the reason it crashed');
  writeFileSync(join(folder, 'requests.jsonl'), `${JSON.stringify({ method: 'PUT', host: 'h', path: '/b/a', query: [], options: [], begin: 1, status: 200, end: 2 })}\n${last}`);
  const { output } = await run('finish.js', {
    NODE_OPTIONS: '--import "data:text/javascript,process.kill=()=>true"',
    GITHUB_STEP_SUMMARY: summary, STATE_folder: folder, STATE_title: 'server', STATE_recorder: '4194304',
  });
  assert.match(output, /The recorder stopped before the end/);
});

test('any answer means the server is ready, and one silent try is given up', { timeout: 60_000 }, async (t) => {
  const nobody = await freePort();
  const redirects = http.createServer((request, response) => response.writeHead(302, { Location: `http://127.0.0.1:${nobody}/console` }).end());
  let asked = 0;
  const silentOnce = http.createServer((request, response) => {
    asked += 1;
    if (asked > 1) response.end();
    else setTimeout(() => request.socket.destroy(), 25_000).unref();
  });
  t.after(() => [redirects, silentOnce].forEach((one) => { one.close(); one.closeAllConnections(); }));
  const ready = async (one) => {
    await once(one.listen(0, '127.0.0.1'), 'listening');
    const from = Date.now();
    let took;
    await job({ INPUT_TARGET: `http://localhost:${one.address().port}` }, async () => (took = Date.now() - from)); // job() fails if start.js does
    return took;
  };
  const [redirect, silent] = await Promise.allSettled([ready(redirects), ready(silentOnce)]);
  assert.equal(redirect.status, 'fulfilled', redirect.reason?.message);
  assert.ok(silent.value < 15_000, `took ${silent.value} ms`);
});
