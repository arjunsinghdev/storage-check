import assert from 'node:assert/strict';
import { test } from 'node:test';
import { locate, operation, place } from '../src/operations.js';

const name = (method, address, options = []) => {
  const [path, query = ''] = address.split('?');
  return operation({ method, host: '127.0.0.1:9000', path, query: [...new URLSearchParams(query).keys()], options });
};

test('names the S3 operation', () => {
  const cases = [
    ['GET', '/', 'ListBuckets'],
    ['PUT', '/b', 'CreateBucket'],
    ['PUT', '/b/', 'CreateBucket'],
    ['HEAD', '/b', 'HeadBucket'],
    ['DELETE', '/b', 'DeleteBucket'],
    ['GET', '/b?list-type=2&prefix=x', 'ListObjectsV2'],
    ['GET', '/b?prefix=x', 'ListObjects'],
    ['GET', '/b?versions', 'ListObjectVersions'],
    ['GET', '/b?location', 'GetBucketLocation'],
    ['PUT', '/b?lifecycle', 'PutBucketLifecycleConfiguration'],
    ['POST', '/b?delete', 'DeleteObjects'],
    ['PUT', '/b/a/b.txt', 'PutObject'],
    ['PUT', '/b/a?tagging', 'PutObjectTagging'],
    ['PUT', '/b/a?partNumber=1&uploadId=x', 'UploadPart'],
    ['PUT', '/b/a?renameObject', 'RenameObject'],
    ['POST', '/b/a?uploads', 'CreateMultipartUpload'],
    ['POST', '/b/a?uploadId=x', 'CompleteMultipartUpload'],
    ['DELETE', '/b/a?uploadId=x', 'AbortMultipartUpload'],
    ['DELETE', '/b/a', 'DeleteObject'],
    ['GET', '/b/a?x-id=GetObject', 'GetObject'],
    ['HEAD', '/b/a', 'HeadObject'],
  ];
  for (const [method, address, expected] of cases) assert.equal(name(method, address), expected, `${method} ${address}`);
  assert.equal(name('PUT', '/b/a', ['x-amz-copy-source']), 'CopyObject');
  assert.equal(name('PUT', '/b/a?partNumber=1&uploadId=x', ['x-amz-copy-source']), 'UploadPartCopy');
});

test('recognises what it does not know', () => {
  assert.equal(name('POST', '/moto-api/reset'), 'POST object');
  assert.equal(name('PUT', '/b/a?lifecycle'), 'PUT object');
  assert.equal(operation({ method: 'PUT', host: 'b.example.com', path: '/file', query: [], options: [], etag: '"a"' }), 'PutObject');
});

test('compares only addresses that mean the same', () => {
  for (const host of ['127.0.0.1:9100', '[::1]:9100', '[::ffff:127.0.0.1]', 'localhost', 'storage:9000', '']) assert.equal(place({ host }), '', host);
  assert.equal(place({ host: 'One.s3.example.com:9100' }), 'one.s3.example.com');
  assert.equal(place({ host: '127.0.0.1.nip.io' }), '127.0.0.1.nip.io');
});

test('finds the same file however the address is written', () => {
  const file = { bucket: 'b', key: 'a b/c' };
  assert.deepEqual(locate({ host: '127.0.0.1:9000', path: '/b/a%20b/c' }), file);
  assert.deepEqual(locate({ host: 'S3.localhost:9000', path: '/b/a%20b/c' }), file); // too short for a bucket name
  assert.deepEqual(locate({ host: 'Photos.localhost:9000', path: '/a%20b/c' }), { bucket: 'photos', key: 'a b/c' });
  assert.deepEqual(locate({ host: 'localhost:9000', path: '/b/a%20b/c' }), file);
  assert.deepEqual(locate({ host: 'x', path: '/b/%zz' }), { bucket: 'b', key: '%zz' }); // not valid, kept as it is
});

test('does not mistake a bucket setting or a file for the bucket itself', () => {
  for (const setting of ['metrics', 'analytics', 'inventory', 'intelligent-tiering']) {
    assert.notEqual(name('PUT', `/b?${setting}&id=x`), 'CreateBucket', setting);
    assert.notEqual(name('DELETE', `/b?${setting}&id=x`), 'DeleteBucket', setting);
  }
  // With the bucket in the host this may be a file, and only the server knows.
  const photo = { host: 'one.s3.example.com', path: '/photo.jpg', query: [], options: [] };
  assert.notEqual(operation({ ...photo, method: 'GET' }), 'ListObjects');
  assert.notEqual(operation({ ...photo, method: 'DELETE' }), 'DeleteBucket');
});
