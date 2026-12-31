// Runs at the end of the job, even when the tests failed: writes the report, then removes the server.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { containerLogs, docker } from './docker.js';
import { annotate, input, log, logGroup, savedState, writeSummary } from './github.js';
import { makeReport } from './report.js';

const folder = savedState('folder');
const container = savedState('container');
const recorder = Number(savedState('recorder')); // empty if the start failed, and then there is nothing to report

if (recorder) {
  await stopRecorder();
  try {
    report();
  } catch (error) {
    annotate('warning', 'Storage check could not write its report', error.message); // not a reason to fail your tests
  }
}
if (container) {
  logGroup('Last lines from the server', await containerLogs(container, 100).catch((error) => error.message));
  await docker('rm', '--force', '--volumes', container).catch((error) => log(`Couldn't remove the server: ${error.message}`));
}

async function stopRecorder() {
  try {
    process.kill(recorder);
  } catch {
    const errors = readFileSync(join(folder, 'recorder-errors.txt'), 'utf8').slice(-2000);
    annotate('error', 'The recorder stopped before the end', `Your tests could not reach the server after that, and the report is not complete. ${errors}`);
  }
  // It writes down what is still waiting, then ends. Usually that takes a few milliseconds.
  for (let left = 30; left && isRunning(recorder); left--) await wait(100);
}

function isRunning(id) {
  try {
    return process.kill(id, 0); // 0 only asks
  } catch {
    return false;
  }
}

function report() {
  const title = savedState('title');
  const file = join(folder, 'requests.jsonl');
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  const { markdown, ignored, requests, unreadable } = makeReport({
    title, tested: savedState('tested'), conditions: savedState('conditions'), entries: lines.map((line) => JSON.parse(line)),
  });
  writeSummary(markdown);
  logGroup('Report', markdown);

  if (!requests) annotate('warning', `${title} was not tested`, 'Your tests sent nothing to it. They probably use another address.');
  const kind = input('fail-on-ignored').toLowerCase() === 'true' ? 'error' : 'warning';
  if (ignored.length) annotate(kind, `${title} ignored a condition`, 'A request that should have been refused was accepted. See the storage check report on this page.');
  // Then nothing was judged, and a job that relies on the check must not pass.
  if (unreadable) annotate(kind, 'Ignored conditions were not checked', `${unreadable} of the connections could not be read. Only plain HTTP/1.1 is understood. See the storage check report on this page.`);
  if (kind === 'error' && (ignored.length || unreadable)) process.exitCode = 1;
}
