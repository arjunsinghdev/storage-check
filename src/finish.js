// Runs at the end of the job, even when the tests failed: writes the report, then removes the server.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { containerLogs, docker } from './docker.js';
import { annotate, input, logGroup, savedState, writeSummary } from './github.js';
import { makeReport } from './report.js';

const folder = savedState('folder');
const container = savedState('container');
const recorder = Number(savedState('recorder')); // empty if the start failed, and then there is nothing to report

if (recorder) {
  stopRecorder();
  try {
    report();
  } catch (error) {
    annotate('warning', 'Storage check could not write its report', error.message); // not a reason to fail your tests
  }
}
if (container) {
  logGroup('Last lines from the server', await containerLogs(container, 100).catch((error) => error.message));
  await docker('rm', '--force', '--volumes', container).catch((error) => console.log(error.message));
}

function stopRecorder() {
  try {
    process.kill(recorder);
  } catch {
    const errors = readFileSync(join(folder, 'recorder-errors.txt'), 'utf8').slice(-2000);
    annotate('error', 'The recorder stopped before the end', `Your tests could not reach the server after that, and the report is not complete. ${errors}`);
  }
}

function report() {
  const title = savedState('title');
  const file = join(folder, 'requests.jsonl');
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  const { markdown, ignored, requests } = makeReport({
    title, tested: savedState('tested'), conditions: savedState('conditions'), entries: lines.map((line) => JSON.parse(line)),
  });
  writeSummary(markdown);
  logGroup('Report', markdown);

  if (!requests) annotate('warning', `${title} was not tested`, 'Your tests sent nothing to it. They probably use another address.');
  if (ignored.length) {
    const fail = input('fail-on-ignored').toLowerCase() === 'true';
    annotate(fail ? 'error' : 'warning', `${title} ignored a condition`, 'A request that should have been refused was accepted. See the storage check report on this page.');
    if (fail) process.exitCode = 1;
  }
}
