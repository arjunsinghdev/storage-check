// Turns the recorded requests into the page shown on the run.
import { findIgnoredConditions } from './ignored.js';
import { operation } from './operations.js';

const MAX_ROWS = 40;

// Answers a healthy test suite gets all the time.
const ORDINARY = { 304: 'not changed', 404: 'not found', 412: 'condition not met', 416: 'past the end of the file' };

const HINTS = [
  { when: ({ status, code }) => status === 501 || code === 'NotImplemented', text: "The server doesn't have this feature." },
  { when: ({ status }) => status === 403, text: "Usually the keys or the region in your tests aren't the server's. Fine if a test sends wrong keys on purpose." },
  { when: ({ code }) => code === 'NoSuchBucket', text: 'Create the bucket in your job or your tests.', started: 'Add the bucket to the `buckets` input, or create it in your tests.' },
  { when: ({ code }) => code === 'ClientLeft', text: 'Your test closed the connection before the answer came.' },
  { when: ({ code }) => code === 'JobEnded', text: 'Your tests were still waiting for the answer when the job ended.' },
  { when: ({ code }) => code === 'ServerClosed', text: 'The server closed the connection before it had answered in full. Its log may say why.' },
];

// tested is the image of a server this action started. It's empty when the job runs its own server.
// incomplete: some requests are missing, because the recorder crashed or the disk was full.
export function makeReport({ title, tested = '', conditions = '', entries: all, incomplete = false }) {
  const entries = all.filter((entry) => !entry.unreadable);
  const unreadable = all.length - entries.length;
  // A missing request could be the delete that explains everything, so then nothing is judged.
  const ignored = unreadable || incomplete ? [] : findIgnoredConditions(entries);
  const refused = groupRefusals(entries);
  const lines = [`# Storage check: ${title}`, ''];
  if (incomplete) lines.push("**Some requests are missing from the recording, so this report is not complete and ignored conditions weren't checked.** The recorder stopped early, or the disk was full.", '');
  if (!all.length) {
    if (!incomplete) lines.push('**Your tests sent nothing to this server, so nothing was checked.**', '',
      'They probably use another address, or were skipped. Point them at the `endpoint` output of this action.');
    return { markdown: finish(lines), ignored, unreadable, requests: 0 };
  }

  lines.push(`${count(entries.length, 'request')}${tested && ` to \`${tested}\``}.`, '');
  if (unreadable) lines.push(`**${count(unreadable, 'connection')} couldn't be read, so this report is not complete and ignored conditions weren't checked.** Only plain HTTP/1.1 is understood.`, '');
  if (ignored.length) lines.push('## Ignored without an error', '', "The server said yes to these, but didn't do what was asked. Your tests may still have passed.", '', ...explainIgnored(ignored, conditions), '');
  if (refused.rows.length) {
    lines.push('## Refused', '', '| Operation | Times | Answer | What the server said | What it means |', '|---|---|---|---|---|');
    for (const row of refused.rows.slice(0, MAX_ROWS)) {
      const hint = HINTS.find(({ when }) => when(row));
      lines.push(`| ${cell(row.name)} | ${row.times} | ${row.status || 'none'} ${cell(row.code)} | ${cell(row.message)} | ${(tested && hint?.started) || hint?.text || ''} |`);
    }
    if (refused.rows.length > MAX_ROWS) lines.push('', `${refused.rows.length - MAX_ROWS} more kinds aren't shown.`);
    lines.push('');
  }
  if (!ignored.length && !unreadable && !incomplete) lines.push(nothingIgnored(entries), '');
  if (refused.everyday.length) lines.push(`Everyday answers that are not listed above: ${refused.everyday.map(([status, times]) => `${ORDINARY[status]} (${status}) ${count(times, 'time')}`).join(', ')}.`, '');
  lines.push(...whatWasUsed(entries));
  return { markdown: finish(lines), ignored, unreadable, requests: all.length };
}

function explainIgnored(ignored, conditions) {
  const lines = [];
  const explain = (kind, asked, header, truth) => {
    const cases = ignored.filter((one) => one.kind === kind);
    if (!cases.length) return;
    const [{ operation: name, bucket, key, removes }] = cases;
    lines.push(`- **"${asked}" was ignored ${count(cases.length, 'time')}.** Example: ${code([bucket, key].filter(Boolean).join('/'))}. ${truth} ` +
      `So the ${name} with \`${header}\` should have been refused, but the server said yes and ${removes ? 'deleted' : 'saved'} the file.`);
  };
  explain('only-if-new', "Only if the file doesn't exist", 'If-None-Match: *', 'The file was already there.');
  explain('only-if-unchanged', "Only if the file hasn't changed", 'If-Match', 'The file had changed or was gone.');
  lines.push('', `Anything built on this, such as a lock or a "create once" step, isn't safe on this server. ${conditions}`.trim());
  return lines;
}

// "Nothing was found" and "nothing was tried" are different results.
function nothingIgnored(entries) {
  if (!entries.some(({ status }) => status)) return '**The server answered none of these requests, so nothing was checked.**';
  const asked = entries.filter((entry) => ['PUT', 'POST', 'DELETE'].includes(entry.method) && (entry['if-none-match'] || entry['if-match']));
  const kept = asked.filter(({ status }) => status === 412).length;
  const byItself = entries.some(({ method, status, query }) => method === 'PUT' && status < 300 && (query.includes('lifecycle') || query.includes('replication')));
  const found = `**No ignored condition was found.**${byItself ? ' Your tests set a lifecycle or replication rule. After that the server may change files by itself, so files under such a rule were not judged.' : ''}`;
  if (!asked.length) return `${found} But no request asked for one, such as "save this only if the file doesn't exist", so locks weren't tested.`;
  if (!kept) return `${found} But the server never had to say no: in ${count(asked.length, 'request')} with a condition, none was refused for it. To test a lock, let two programs try to take it.`;
  return `${found} The server said no ${count(kept, 'time')} because a condition wasn't met, which is what a lock needs.`;
}

function groupRefusals(entries) {
  const rows = new Map();
  const everyday = [];
  for (const entry of entries) {
    const { status, code = '', message = '' } = entry;
    if (status >= 200 && status < 400 && status !== 304 && !code) continue;
    if (status in ORDINARY && code !== 'NoSuchBucket') {
      everyday.push(status);
      continue;
    }
    const name = operation(entry);
    const id = `${name} ${status} ${code}`;
    if (!rows.has(id)) rows.set(id, { name, status, code, message, times: 0 });
    rows.get(id).times += 1;
  }
  return { rows: [...rows.values()].sort((a, b) => b.times - a.times), everyday: tally(everyday) };
}

function whatWasUsed(entries) {
  const operations = tally(entries.map(operation));
  const conditions = entries.flatMap((entry) => ['if-match', 'if-none-match'].filter((name) => entry[name]));
  const options = tally([...conditions, ...entries.flatMap((entry) => entry.options)].filter((name) => !EVERY_REQUEST.includes(name)));
  const list = (pairs) => pairs.slice(0, MAX_ROWS).map(([name, times]) => `${code(name)} ${times}`).join(', ');
  const lines = ['<details><summary>What your tests used</summary>', '', `**Operations:** ${list(operations)}`];
  if (options.length) lines.push('', `**Request headers:** ${list(options)}`);
  return [...lines, '', '</details>'];
}

// Part of every signed request, so they say nothing about the tests.
const EVERY_REQUEST = ['x-amz-date', 'x-amz-content-sha256', 'x-amz-user-agent', 'x-amz-security-token'];

function tally(names) {
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

const count = (number, word) => `${number} ${word}${number === 1 ? '' : 's'}`;
const finish = (lines) => `${lines.join('\n').trim()}\n\n`;

// File names and server messages come from outside, so they must not be able to change the page.
const plain = (text) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 200);
const cell = (text) => plain(text).replace(/[\\`*_[\]<>|&@#!~]/g, (sign) => `&#${sign.codePointAt(0)};`);
const code = (text) => `<code>${cell(text)}</code>`;
