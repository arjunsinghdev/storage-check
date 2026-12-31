import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findIgnoredConditions } from '../src/ignored.js';

// Each helper returns one recorded request. begin and end say when it started and was answered.
const request = (method, begin, end, status, extra = {}) => ({
  method, host: '127.0.0.1:9000', path: '/b/lock', query: [], options: [], begin, end, status, ...extra,
});
const save = (begin, end, etag, extra) => request('PUT', begin, end, 200, { etag: `"${etag}"`, ...extra });
const NEW = { 'if-none-match': '*' };
const VERSION = (etag) => ({ 'if-match': `"${etag}"` });
const kinds = (...entries) => findIgnoredConditions(entries).map((one) => one.kind);

test('only-if-new: reports a file that was already there', () => {
  assert.deepEqual(kinds(save(1, 2, 'a'), save(3, 4, 'b', NEW)), ['only-if-new']);
});

test('only-if-new: quiet when the server refuses, or the file is new', () => {
  assert.deepEqual(kinds(save(1, 2, 'a'), request('PUT', 3, 4, 412, NEW)), []);
  assert.deepEqual(kinds(save(1, 2, 'a', NEW)), []);
  assert.deepEqual(kinds(save(1, 2, 'a', { path: '/b/other' }), save(3, 4, 'b', NEW)), []);
  assert.deepEqual(kinds(save(1, 2, 'a', { path: '/c/lock' }), save(3, 4, 'b', NEW)), []);
});

test('only-if-new: quiet when the first save failed', () => {
  assert.deepEqual(kinds(request('PUT', 1, 2, 500), save(3, 4, 'b', NEW)), []);
  assert.deepEqual(kinds(request('PUT', 1, undefined, 0), save(3, 4, 'b', NEW)), []);
  assert.deepEqual(kinds(save(1, 2, 'a', { code: 'InternalError' }), save(3, 4, 'b', NEW)), []); // 200 with an error inside
  assert.deepEqual(kinds(request('PUT', 1, undefined, 200), save(3, 4, 'b', NEW)), []); // the answer broke off halfway
});

test('only-if-new: quiet when the file may have been removed in between', () => {
  const removals = [
    request('DELETE', 3, 4, 204),
    request('DELETE', 3, undefined, 0), // no answer, but it may have worked
    request('DELETE', 3, 4, 500),
    request('HEAD', 3, 4, 404),
    request('POST', 3, 4, 200, { path: '/b', query: ['delete'] }),
    request('DELETE', 3, 4, 204, { path: '/b' }),
    request('PUT', 0, 0.5, 200, { path: '/b', query: ['lifecycle'] }), // the server deletes old files by itself
    request('PUT', 3, 4, 200, { path: '/b/other', query: ['renameObject'] }), // may have moved this file away
    request('POST', 3, 4, 200, { path: '/b/x', query: ['something-new'] }), // we don't know what this does
  ];
  for (const removal of removals) assert.deepEqual(kinds(save(1, 2, 'a'), removal, save(5, 6, 'b', NEW)), [], JSON.stringify(removal));
  // A delete that started before the first save but ended after it could have come second.
  assert.deepEqual(kinds(request('DELETE', 1, 4, 204), save(2, 3, 'a'), save(5, 6, 'b', NEW)), []);
});

test('only-if-new: still reported when the removal was refused, too early or elsewhere', () => {
  const later = [save(3, 4, 'a'), save(7, 8, 'b', NEW)];
  assert.deepEqual(kinds(request('DELETE', 5, 6, 403), ...later), ['only-if-new']);
  assert.deepEqual(kinds(request('DELETE', 1, 2, 204), ...later), ['only-if-new']);
  assert.deepEqual(kinds(request('DELETE', 5, 6, 204, { path: '/b/other' }), ...later), ['only-if-new']);
  assert.deepEqual(kinds(request('DELETE', 5, 6, 204, { query: ['uploadId'] }), ...later), ['only-if-new']);
});

test('only-if-new: two overlapping winners are reported once', () => {
  assert.deepEqual(kinds(save(1, 3, 'a', NEW), save(2, 4, 'b', NEW)), ['only-if-new']);
  assert.deepEqual(kinds(save(1, 4, 'a', NEW), save(2, 3, 'b', NEW)), ['only-if-new']);
});

test('only-if-new: reports a lock that two workers got after both saw it was free', () => {
  const look = (begin, end) => request('GET', begin, end, 404);
  assert.deepEqual(kinds(look(1, 3), look(2, 5), save(4, 7, 'a', NEW), save(6, 8, 'b', NEW)), ['only-if-new']);
  // Here the second look came after the first save, so something removed the file.
  assert.deepEqual(kinds(save(1, 2, 'a', NEW), look(3, 4), save(5, 6, 'b', NEW)), []);
});

test('only-if-new: quiet when an overlapping plain save could have come second', () => {
  assert.deepEqual(kinds(save(1, 3, 'a'), save(2, 4, 'b', NEW)), []);
});

test('only-if-new: works for multipart uploads and copies', () => {
  const finish = request('POST', 3, 4, 200, { query: ['uploadId'], ...NEW });
  const copy = save(3, 4, 'b', { options: ['x-amz-copy-source'], ...NEW });
  assert.deepEqual(kinds(save(1, 2, 'a'), finish), ['only-if-new']);
  assert.deepEqual(kinds(save(1, 2, 'a'), copy), ['only-if-new']);
});

test('quiet when a delete or save came after a multipart upload started', () => {
  const start = request('POST', 1, 2, 200, { query: ['uploads'] });
  const finish = request('POST', 5, 6, 200, { query: ['uploadId'], etag: '"m-1"' });
  assert.deepEqual(kinds(start, request('DELETE', 3, 4, 204), finish, save(7, 8, 'b', NEW)), []);
  assert.deepEqual(kinds(start, save(3, 4, 'p'), finish, save(7, 8, 'b', VERSION('p'))), []);
  assert.deepEqual(kinds(start, finish, save(7, 8, 'b', NEW)), ['only-if-new']);
});

test('only-if-unchanged: reports a stale version', () => {
  assert.deepEqual(kinds(save(1, 2, 'a'), save(3, 4, 'b'), save(5, 6, 'c', VERSION('a'))), ['only-if-unchanged']);
  assert.deepEqual(kinds(save(1, 2, 'b'), request('DELETE', 3, 4, 204, VERSION('a'))), ['only-if-unchanged']);
});

test('only-if-unchanged: a file that is gone has no version', () => {
  const gone = request('DELETE', 3, 4, 204);
  assert.deepEqual(kinds(save(1, 2, 'a'), gone, save(5, 6, 'b', VERSION('a'))), ['only-if-unchanged']);
  assert.deepEqual(kinds(save(1, 2, 'a'), gone, request('GET', 4.2, 4.4, 404), save(5, 6, 'b', VERSION('a'))), ['only-if-unchanged']);
  assert.deepEqual(kinds(save(1, 2, 'a'), gone, request('PUT', 4.2, undefined, 0), save(5, 6, 'b', VERSION('a'))), []);
  // Amazon says yes when you delete a file that is already gone, whatever version you ask for.
  assert.deepEqual(kinds(save(1, 2, 'a'), gone, request('DELETE', 5, 6, 204, VERSION('a'))), []);
  assert.deepEqual(kinds(request('DELETE', 1, 2, 204, VERSION('a')), request('DELETE', 3, 4, 204, VERSION('a'))), []);
});

test('only-if-unchanged: quiet when the version was right, unknown or could have been', () => {
  assert.deepEqual(kinds(save(1, 2, 'a'), save(3, 4, 'b', VERSION('a'))), []);
  assert.deepEqual(kinds(save(1, 2, 'a'), save(3, 4, 'b', { 'if-match': 'a' })), []); // no quotes
  assert.deepEqual(kinds(save(1, 2, 'b', VERSION('a'))), []); // written before we were watching
  assert.deepEqual(kinds(save(1, 2, 'a'), save(3, 4, 'b', { 'if-match': '*' })), []);
  assert.deepEqual(kinds(save(1, 2, 'a'), save(3, 4, 'b', { 'if-match': '"*"' })), []);
  assert.deepEqual(kinds(save(1, 2, 'a'), save(3, 4, 'b', { 'if-match': '"old", "a"' })), []);
  assert.deepEqual(kinds(save(1, 2, 'b'), request('DELETE', 3, 4, 204, { query: ['versionId'], ...VERSION('a') })), []);
  assert.deepEqual(kinds(request('PUT', 1, 2, 200), save(3, 4, 'c', VERSION('a'))), []); // no ETag seen
  assert.deepEqual(kinds(save(1, 2, 'b'), request('PUT', 2.5, undefined, 0), save(3, 4, 'c', VERSION('a'))), []);
  assert.deepEqual(kinds(save(1, 2, 'b'), save(2.5, 5, 'a'), save(3, 4, 'c', VERSION('a'))), []);
});

test('only-if-unchanged: two requests that replaced the same version', () => {
  assert.deepEqual(kinds(save(1, 3, 'b', VERSION('a')), save(2, 4, 'c', VERSION('a'))), ['only-if-unchanged']);
  // The same content gives the same ETag, so replacing it with itself is fine.
  assert.deepEqual(kinds(save(1, 3, 'a', VERSION('a')), save(2, 4, 'c', VERSION('a'))), []);
  // Something put version "a" back in between.
  assert.deepEqual(kinds(save(1, 2, 'b', VERSION('a')), save(3, 4, 'a'), save(5, 6, 'c', VERSION('a'))), []);
  assert.deepEqual(kinds(save(1, 2, 'b', VERSION('a')), request('DELETE', 3, 4, 204, { query: ['versionId'] }), save(5, 6, 'c', VERSION('a'))), []);
  assert.deepEqual(kinds(save(1, 2, 'b', VERSION('a')), request('POST', 3, 4, 204, { path: '/b' }), save(5, 6, 'c', VERSION('a'))), []);
});

test('quiet about a slow request that outlasts the part we look at', () => {
  const many = Array.from({ length: 1500 }, (_, i) => save(4 + 2 * i, 5 + 2 * i, 'x'));
  const entries = [save(1, 9000, 'a', NEW), save(2, 3, 'b', NEW), ...many, request('DELETE', 8000, 8001, 204)];
  assert.deepEqual(kinds(...entries), []); // the slow one may have come last, after the delete
});

test('knows that a bucket name can be in the host', () => {
  const at = (host) => ({ host, path: '/locks/a' });
  const [one, two] = ['one.s3.example.com', 'two.s3.example.com'].map(at);
  assert.deepEqual(kinds(save(1, 2, 'a', one), save(3, 4, 'b', { ...two, ...NEW })), []); // two buckets
  assert.deepEqual(kinds(save(1, 2, 'a', one), save(3, 4, 'b', { ...one, ...NEW })), ['only-if-new']);
  assert.deepEqual(kinds(save(1, 2, 'a', one), save(1.2, 1.4, 'a', two), save(3, 4, 'b', { ...one, ...NEW })), []); // could be the same file
  const emptied = request('POST', 2.5, 2.6, 200, { host: one.host, path: '/', query: ['delete'] });
  assert.deepEqual(kinds(save(1, 2, 'a', one), emptied, save(3, 4, 'b', { ...one, ...NEW })), []);
  // Removed through another address of the same server.
  assert.deepEqual(kinds(save(1, 2, 'a', one), request('DELETE', 2.5, 2.6, 204, { path: '/one/locks/a' }), save(3, 4, 'b', { ...one, ...NEW })), []);
  // A file in no folder looks like a bucket.
  const lock = { host: one.host, path: '/lock' };
  assert.deepEqual(kinds(save(1, 2, 'a', lock), save(3, 4, 'b', { ...lock, ...NEW })), ['only-if-new']);
  assert.deepEqual(kinds(save(1, 2, 'a', lock), request('DELETE', 2.5, 2.6, 204, lock), save(3, 4, 'b', { ...lock, ...NEW })), []);
});

test('quiet after something that may have changed every bucket', () => {
  const changes = [
    { path: '/moto-api/reset' },
    { path: '/_localstack/state/reset' },
    { path: '/' },
    { method: 'PUT', path: '/other', query: ['replication'], begin: 0.2, end: 0.4 }, // goes on by itself
    { method: 'DELETE', path: '/b/', options: ['x-minio-force-delete'] }, // a whole folder
  ];
  for (const change of changes) assert.deepEqual(kinds(save(1, 2, 'a'), request('POST', 3, 4, 200, change), save(5, 6, 'b', NEW)), [], JSON.stringify(change));
  assert.deepEqual(kinds(save(1, 2, 'a'), request('POST', 3, 4, 200, { path: '/other', query: ['delete'] }), save(5, 6, 'b', NEW)), ['only-if-new']);
});

test('still judges a file after thousands of clean-ups', () => {
  const cleanUps = Array.from({ length: 3000 }, (_, i) => request('POST', 10 + 2 * i, 11 + 2 * i, 200, { path: '/b', query: ['delete'] }));
  assert.deepEqual(kinds(save(1, 2, 'x'), ...cleanUps, save(7001, 7002, 'a', NEW), save(7003, 7004, 'b', NEW)), ['only-if-new']);
  assert.deepEqual(kinds(save(1, 2, 'x'), ...cleanUps, save(7001, 7002, 'a', NEW)), []);
});

test('stays quick when thousands of requests hit one file', () => {
  const many = Array.from({ length: 20_000 }, (_, i) => save(2 * i, 2 * i + 1, `v${i}`, i % 2 ? VERSION(`v${i - 1}`) : {}));
  const start = performance.now();
  assert.deepEqual(kinds(...many), []);
  assert.ok(performance.now() - start < 3000);
});

test('stays small when a bucket is emptied after every test', () => {
  const entries = [];
  for (let round = 0; round < 3000; round++) {
    for (let i = 0; i < 30; i++) entries.push(save(entries.length, entries.length + 0.5, 'a', { path: `/b/${round}/${i}` }));
    entries.push(request('POST', entries.length, entries.length + 0.5, 200, { path: '/b', query: ['delete'] }));
  }
  const start = performance.now();
  assert.deepEqual(kinds(...entries.slice(0, 1), ...entries.slice(1, 60_000)), []);
  assert.ok(performance.now() - start < 3000);
});
