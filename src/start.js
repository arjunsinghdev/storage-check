// Runs at the start: gets a storage server ready, then puts the recorder in front of it.
import { spawn } from 'node:child_process';
import { mkdtempSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { containerLogs, docker } from './docker.js';
import { annotate, hideInLogs, log, logGroup, saveState, setOutput, setVariable } from './github.js';
import { readInputs } from './inputs.js';
import { send } from './sign.js';

const START_LIMIT = 90_000;
let container;

try {
  await start(readInputs());
} catch (error) {
  annotate('error', 'Storage check could not start', error.message);
  if (container) logGroup('Last lines from the server', await containerLogs(container, 50).catch(() => 'The server was not started.'));
  process.exitCode = 1;
}

async function start(choice) {
  const folder = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'storage-check-'));
  const { title, server, keys, buckets, port } = choice;
  saveState('folder', folder);
  saveState('title', title);
  saveState('tested', choice.image ?? '');
  saveState('conditions', server?.conditions ?? '');

  const target = choice.target ?? (await startServer(choice, folder));
  if (choice.target) await untilItWorks(() => anyAnswer(`http://${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}/`), 30_000);
  await startRecorder(port, target, folder);

  const endpoint = `http://127.0.0.1:${port}`;
  setOutput('endpoint', endpoint);
  if (choice.setEnv) setVariable('AWS_ENDPOINT_URL', endpoint);
  if (keys) {
    // Hiding a key you chose, such as "test", would hide that word everywhere in your logs.
    if (choice.madeSecret) hideInLogs(keys.secretKey);
    setOutput('access-key', keys.accessKey);
    setOutput('secret-key', keys.secretKey);
    setOutput('region', keys.region);
  }
  if (keys && choice.setEnv) {
    setVariable('AWS_ACCESS_KEY_ID', keys.accessKey);
    setVariable('AWS_SECRET_ACCESS_KEY', keys.secretKey);
    setVariable('AWS_REGION', keys.region);
    setVariable('AWS_DEFAULT_REGION', keys.region);
    // A token from an earlier step belongs to other keys, and servers refuse the mix.
    if (process.env.AWS_SESSION_TOKEN) setVariable('AWS_SESSION_TOKEN', '');
  }
  console.log(`${title} is ready at ${endpoint}${buckets?.length ? ` with bucket ${buckets.join(', ')}` : ''}`);
}

async function startServer({ title, server, image, keys, buckets, ...choice }, folder) {
  container = choice.container;
  saveState('container', container); // first, so that finish.js can clean up even if something below fails
  console.log(`Starting ${title} from ${image}`);
  const present = await docker('image', 'inspect', image).then(() => true, () => false);
  if (!present) await download(image);
  await docker(
    'run', '--detach', '--name', container, '--publish', `127.0.0.1::${server.port}`,
    ...server.options({ ...keys, folder }), image, ...(server.command ?? []),
  );
  const port = Number((await docker('port', container, String(server.port))).match(/:(\d+)$/m)[1]);
  if (server.setUp) await untilItWorks(() => server.setUp(container, keys), START_LIMIT);
  await untilItWorks(() => makeBuckets(`http://127.0.0.1:${port}`, keys, buckets), START_LIMIT);
  return { host: '127.0.0.1', port };
}

async function download(image) {
  for (let left = 2; ; left--) {
    try {
      return await docker('pull', '--quiet', image);
    } catch (error) {
      if (!left) throw error;
      log(`Couldn't download the image, trying again in 5 seconds: ${error.message}`);
      await wait(5000);
    }
  }
}

// A server can answer before it is able to save anything, so "ready" means a file was saved.
async function makeBuckets(server, keys, buckets) {
  const ask = async (what, good, method, path, body) => {
    const { status, text } = await send(method, `${server}${path}`, keys, body);
    if (!good.includes(status)) throw new Error(`${what} answered ${status} ${text.slice(0, 300)}`);
  };
  // As on Amazon, a bucket outside us-east-1 has to name its region.
  const place = keys.region === 'us-east-1' ? '' :
    `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${keys.region}</LocationConstraint></CreateBucketConfiguration>`;
  const spare = 'storage-check-ready';
  for (const bucket of buckets.length ? buckets : [spare]) {
    await ask(`Creating bucket ${bucket}`, [200, 409], 'PUT', `/${bucket}`, place);
    await ask('Saving a file', [200], 'PUT', `/${bucket}/storage-check-ready`, 'ready');
    await ask('Deleting a file', [200, 204], 'DELETE', `/${bucket}/storage-check-ready`);
  }
  if (!buckets.length) await ask('Deleting a bucket', [200, 204, 404], 'DELETE', `/${spare}`);
}

function startRecorder(port, target, folder) {
  const errors = openSync(join(folder, 'recorder-errors.txt'), 'a');
  const script = join(import.meta.dirname, 'recorder.js');
  // The recorder runs beside your tests, and GitHub gives this token only to actions.
  const { ACTIONS_RUNTIME_TOKEN, ...env } = process.env;
  const recorder = spawn(process.execPath, [script, String(port), target.host, String(target.port), join(folder, 'requests.jsonl')], {
    detached: true, env, stdio: ['ignore', 'ignore', errors, 'ipc'],
  });
  return new Promise((resolve, reject) => {
    recorder.once('exit', () => reject(new Error('The recorder stopped before it was ready.')));
    recorder.once('message', ({ error }) => {
      if (error === 'EADDRINUSE') return reject(new Error(`Port ${port} is already in use. Choose another with the port input.`));
      if (error) return reject(new Error(`The recorder could not start: ${error}`));
      saveState('recorder', recorder.pid);
      // Let this step end while the recorder keeps running.
      recorder.disconnect();
      recorder.unref();
      resolve();
    });
  });
}

async function anyAnswer(url) {
  const answer = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  await answer.body?.cancel();
}

async function untilItWorks(action, limit) {
  const deadline = Date.now() + limit;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (container && (await docker('inspect', '--format', '{{.State.Running}}', container)) !== 'true') throw new Error('The server stopped while starting.');
      if (Date.now() > deadline) throw new Error(`The server wasn't ready in time. Last problem: ${error.cause?.message || error.message}`);
      await wait(500);
    }
  }
}
