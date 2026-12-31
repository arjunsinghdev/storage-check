// Runs at the end of the job, even when the tests failed: writes the report, then removes the server.
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { containerLogs, docker } from './docker.js';
import { annotate, input, logGroup, savedState, writeSummary } from './github.js';
import { makeReport } from './report.js';
import { servers } from './servers.js';

const container = savedState('container');
const recorder = Number(savedState('recorder'));

try {
  if (recorder) await report();
} finally {
  if (container) await cleanUp();
}

async function report() {
  const { title, conditions } = servers[savedState('name')];
  const entries = await readRequests(join(savedState('folder'), 'requests.jsonl'));
  const { markdown, ignored, requests } = makeReport({ title, conditions, image: savedState('image'), entries });
  writeSummary(markdown);
  logGroup('Report', markdown);

  if (!requests) annotate('warning', `${title} was not tested`, 'Your tests sent nothing to it. They probably use another address.');
  if (ignored.length) {
    const fail = input('fail-on-ignored') === 'true';
    annotate(fail ? 'error' : 'warning', `${title} ignored a condition`, 'A request that should have been refused was accepted. See the storage check report on this page.');
    if (fail) process.exitCode = 1;
  }
}

async function readRequests(file) {
  const entries = [];
  if (!existsSync(file)) return entries;
  for await (const line of createInterface({ input: createReadStream(file) })) {
    if (line) entries.push(JSON.parse(line));
  }
  return entries;
}

async function cleanUp() {
  logGroup('Last lines from the server', await containerLogs(container, 100).catch((error) => error.message));
  try {
    if (recorder) process.kill(recorder);
  } catch {
    // It had already stopped.
  }
  await docker('rm', '--force', '--volumes', container).catch((error) => console.log(error.message));
}
