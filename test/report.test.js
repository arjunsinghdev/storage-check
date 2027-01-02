import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeReport } from '../src/report.js';

const server = { title: 'Garage', tested: 'dxflrs/garage:v2.6.0', conditions: 'KNOWN LIMIT' };
const entry = (method, status, extra = {}) => ({ method, host: '127.0.0.1:9000', path: '/b/a', query: [], options: [], begin: 1, end: 2, status, ...extra });

test('gives advice that fits a server the job runs itself', () => {
  const entries = [entry('GET', 404, { code: 'NoSuchBucket' })];
  assert.match(makeReport({ title: 'localhost:9000', entries }).markdown, /Create the bucket in your job/);
  assert.match(makeReport({ ...server, entries }).markdown, /`buckets` input/);
});

test('says so when the tests never reached the server', () => {
  const { markdown, requests } = makeReport({ ...server, entries: [] });
  assert.equal(requests, 0);
  assert.match(markdown, /nothing was checked/);
});

test('explains an ignored condition', () => {
  const { markdown, ignored } = makeReport({ ...server, entries: [entry('PUT', 200), entry('PUT', 200, { begin: 3, end: 4, 'if-none-match': '*' })] });
  assert.equal(ignored.length, 1);
  assert.match(markdown, /Ignored without an error/);
  assert.match(markdown, /ignored 1 time\./);
  assert.match(markdown, /<code>b\/a<\/code>/);
  assert.match(markdown, /KNOWN LIMIT/);
});

test('groups refusals and leaves everyday answers out', () => {
  const refusal = entry('PUT', 501, { query: ['tagging'], code: 'NotImplemented', message: 'no tags' });
  const { markdown } = makeReport({ ...server, entries: [refusal, refusal, entry('GET', 404), entry('PUT', 412), entry('GET', 304), entry('GET', 416), entry('GET', 200)] });
  assert.match(markdown, /\| PutObjectTagging \| 2 \| 501 NotImplemented \| no tags \| The server doesn't have this feature\. \|/);
  assert.match(markdown, /not found \(404\) 1 time, condition not met \(412\) 1 time/);
  assert.equal(markdown.match(/^\| (?!Operation)/gm).length, 1);
});

test('a strange method cannot change the page', () => {
  const { markdown } = makeReport({ ...server, entries: [entry('GET|</table><h1>', 400)] });
  assert.match(markdown, /^\| GET&#124;&#60;\/table&#62;&#60;h1&#62; object \| 1 \| 400/m);
});

test('a missing bucket is not an everyday answer', () => {
  const { markdown } = makeReport({ ...server, entries: [entry('GET', 404, { code: 'NoSuchBucket' })] });
  assert.match(markdown, /`buckets` input/);
});

test('a clean run says whether locks were tested at all', () => {
  const report = (...entries) => makeReport({ ...server, entries });
  const lock = (status) => entry('PUT', status, { begin: 3, end: 4, 'if-none-match': '*' });
  const reading = entry('GET', 304, { 'if-none-match': '"tag"' });
  assert.deepEqual(report(entry('GET', 200)).ignored, []);
  assert.match(report(entry('GET', 200), reading).markdown, /locks weren't tested/);
  assert.match(report(lock(200)).markdown, /in 1 request with a condition, none was refused/);
  assert.match(report(entry('PUT', 200), lock(412), lock(412)).markdown, /said no 2 times because a condition wasn't met/);
  assert.doesNotMatch(report(entry('PUT', 200), lock(200)).markdown, /No ignored condition/);
});

test('names and messages from outside cannot change the page', () => {
  const nasty = 'x|</code><img src=x>\n# big `y` [link](http://e) @someone';
  const { markdown } = makeReport({ ...server, entries: [entry('PUT', 400, { code: nasty, message: nasty }), entry('PUT', 200, { path: `/b/${encodeURIComponent(nasty)}` }), entry('PUT', 200, { path: `/b/${encodeURIComponent(nasty)}`, begin: 3, end: 4, 'if-none-match': '*' })] });
  assert.ok(!markdown.includes('<img') && !markdown.includes('\n# big') && !markdown.includes('[link]') && !markdown.includes('@someone'));
});

test('does not accuse anyone when part of the traffic was unreadable', () => {
  const lock = [entry('PUT', 200), entry('PUT', 200, { begin: 3, end: 4, 'if-none-match': '*' })];
  const { markdown, ignored, unreadable } = makeReport({ ...server, entries: [...lock, { unreadable: 'Not an HTTP/1.1 request' }] });
  assert.deepEqual([ignored, unreadable], [[], 1]);
  assert.match(markdown, /1 connection couldn't be read/);
});

test('reading a delete marker is not a missing feature', () => {
  const { markdown } = makeReport({ ...server, entries: [entry('GET', 405, { code: 'MethodNotAllowed' })] });
  assert.ok(!markdown.includes("doesn't have this feature"));
});
