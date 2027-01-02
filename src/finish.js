// Runs at the end of the job, even when the tests failed: writes the report, then removes the server.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { containerLogs, docker } from './docker.js';
import { annotate, input, log, logGroup, savedState, writeSummary } from './github.js';
import { makeReport } from './report.js';

const folder = savedState('folder');
const container = savedState('container');
const recording = join(folder, 'requests.jsonl');
const recorder = Number(savedState('recorder')); // empty if the start failed, and then there is nothing to report
const LAST_LINE = '{"finished":true}\n'; // see recorder.js

// A job that relies on the check must not pass when nothing could be judged. Other jobs only get a warning.
const strict = input('fail-on-ignored').toLowerCase() === 'true';
const problem = (title, text) => {
  annotate(strict ? 'error' : 'warning', title, text);
  if (strict) process.exitCode = 1;
};

if (recorder) {
  const complete = await stopRecorder();
  try {
    report(complete);
  } catch (error) {
    problem('Storage check could not write its report', error.message);
  }
}
if (container) {
  logGroup('Last lines from the server', await containerLogs(container, 100).catch((error) => error.message));
  await docker('rm', '--force', '--volumes', container).catch((error) => log(`Couldn't remove the server: ${error.message}`));
}

// True if everything was written down. The recorder may have ended long ago, and inside a container an ended
// process can still look alive, so only its last line counts.
async function stopRecorder() {
  try {
    const early = lastLine() === LAST_LINE; // something else ended it during the job
    process.kill(recorder);
    if (process.platform === 'win32') return true; // Windows ends it at once, without a last line. Only for trying things out
    for (let left = early ? 0 : 30; left; left--) {
      if (lastLine() === LAST_LINE) return true;
      await wait(100);
    }
  } catch {
    // It isn't there any more.
  }
  const errors = readFileSync(join(folder, 'recorder-errors.txt'), 'utf8').slice(-2000);
  annotate('error', 'The recorder stopped before the end', `Your tests could not reach the server after that, and the report is not complete. ${errors}`);
  return false;
}

function lastLine() {
  const file = openSync(recording, 'r');
  const end = Buffer.alloc(LAST_LINE.length);
  readSync(file, end, 0, end.length, Math.max(0, fstatSync(file).size - end.length));
  closeSync(file);
  return end.toString();
}

function readRecording() {
  if (!existsSync(recording)) return [];
  return readFileSync(recording, 'utf8').split('\n').filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { lost: true }; // cut in half, for example when the disk was full
    }
  });
}

function report(complete) {
  const title = savedState('title');
  const lines = readRecording();
  const entries = lines.filter((line) => !line.lost && !line.finished);
  const incomplete = !complete || lines.some((line) => line.lost);
  const { markdown, ignored, requests, unreadable } = makeReport({
    title, tested: savedState('tested'), conditions: savedState('conditions'), entries, incomplete,
  });
  writeSummary(markdown);
  logGroup('Report', markdown);

  if (ignored.length) problem(`${title} ignored a condition`, 'A request that should have been refused was accepted. See the storage check report on this page.');
  if (incomplete) problem('Ignored conditions were not checked', 'Some requests are missing from the recording. See the storage check report on this page.');
  else if (!requests) problem(`${title} was not tested`, 'Your tests sent nothing to it. They probably use another address.');
  else if (!unreadable && !entries.some(({ status }) => status)) problem(`${title} was not tested`, 'It answered none of the requests your tests sent. See the storage check report on this page.');
  if (unreadable) problem('Ignored conditions were not checked', `${unreadable} of the connections could not be read. Only plain HTTP/1.1 is understood. See the storage check report on this page.`);
}
