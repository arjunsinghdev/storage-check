// Runs at the start: starts the server, waits until it can save a file, then puts the recorder in front.
import { spawn } from 'node:child_process';
import { mkdtempSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { containerLogs, docker } from './docker.js';
import { annotate, input, logGroup, saveState, setOutput, setVariable } from './github.js';
import { readInputs } from './inputs.js';
import { send } from './sign.js';

const START_LIMIT = 90_000;

async function start({ name, server, image, container, keys, buckets, port }) {
  const folder = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'storage-check-'));
  // Saved first, so that finish.js can clean up even if something below fails.
  for (const [key, value] of Object.entries({ name, container, image, folder })) saveState(key, value);

  console.log(`Starting ${server.title} from ${image}`);
  await retry('download the image', () => docker('pull', '--quiet', image), 3);
  await docker(
    'run', '--detach', '--name', container, '--publish', `127.0.0.1::${server.port}`,
    ...server.options({ ...keys, folder }), image, ...(server.command ?? []),
  );
  const serverPort = (await docker('port', container, String(server.port))).match(/:(\d+)$/m)[1];

  const deadline = Date.now() + START_LIMIT;
  if (server.setUp) await untilItWorks(container, deadline, () => server.setUp(container, keys));
  await untilItWorks(container, deadline, () => makeBuckets(`http://127.0.0.1:${serverPort}`, keys, buckets));
  await startRecorder(port, serverPort, folder);

  const endpoint = `http://127.0.0.1:${port}`;
  const values = { endpoint, 'access-key': keys.accessKey, 'secret-key': keys.secretKey, region: keys.region };
  for (const [name, value] of Object.entries(values)) setOutput(name, value);
  if (input('set-env') !== 'false') {
    setVariable('AWS_ENDPOINT_URL', endpoint);
    setVariable('AWS_ACCESS_KEY_ID', keys.accessKey);
    setVariable('AWS_SECRET_ACCESS_KEY', keys.secretKey);
    setVariable('AWS_REGION', keys.region);
    setVariable('AWS_DEFAULT_REGION', keys.region);
  }
  console.log(`${server.title} is ready at ${endpoint}${buckets.length ? ` with bucket ${buckets.join(', ')}` : ''}`);
}

// A server can answer before it is able to save anything, so "ready" means a file was saved.
async function makeBuckets(server, keys, buckets) {
  const expect = (what, { status, text }, ...good) => {
    if (!good.includes(status)) throw new Error(`${what} answered ${status} ${text.slice(0, 300)}`);
  };
  expect('Listing buckets', await send('GET', `${server}/`, keys), 200);
  for (const bucket of buckets) {
    expect(`Creating bucket ${bucket}`, await send('PUT', `${server}/${bucket}`, keys), 200, 409);
    expect('Saving a file', await send('PUT', `${server}/${bucket}/storage-check-ready`, keys, 'ready'), 200);
    expect('Deleting a file', await send('DELETE', `${server}/${bucket}/storage-check-ready`, keys), 200, 204);
  }
}

function startRecorder(port, serverPort, folder) {
  const script = join(import.meta.dirname, 'recorder.js');
  const errors = openSync(join(folder, 'recorder-errors.txt'), 'a');
  const recorder = spawn(process.execPath, [script, port, serverPort, join(folder, 'requests.jsonl')].map(String), {
    detached: true, stdio: ['ignore', 'ignore', errors, 'ipc'],
  });
  saveState('recorder', recorder.pid);
  return new Promise((resolve, reject) => {
    recorder.once('exit', () => reject(new Error('The recorder stopped before it was ready.')));
    recorder.once('message', ({ error }) => {
      if (error === 'EADDRINUSE') return reject(new Error(`Port ${port} is already in use. Choose another with the port input.`));
      if (error) return reject(new Error(`The recorder could not start: ${error}`));
      // Let this step end while the recorder keeps running.
      recorder.disconnect();
      recorder.unref();
      resolve();
    });
  });
}

async function untilItWorks(container, deadline, action) {
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if ((await docker('inspect', '--format', '{{.State.Running}}', container)) !== 'true') throw new Error('The server stopped while starting.');
      if (Date.now() > deadline) throw new Error(`The server wasn't ready in time. Last problem: ${error.message}`);
      await wait(500);
    }
  }
}

async function retry(what, action, times) {
  for (let left = times - 1; ; left--) {
    try {
      return await action();
    } catch (error) {
      if (!left) throw error;
      console.log(`Couldn't ${what}, trying again in 5 seconds: ${error.message}`);
      await wait(5000);
    }
  }
}

let container;
try {
  const choice = readInputs();
  container = choice.container;
  await start(choice);
} catch (error) {
  annotate('error', 'Storage check could not start', error.message);
  if (container) logGroup('Last lines from the server', await containerLogs(container, 50).catch(() => 'The server was not started.'));
  process.exitCode = 1;
}
