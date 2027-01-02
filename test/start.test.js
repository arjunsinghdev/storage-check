import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { log } from '../src/github.js';
import { readInputs } from '../src/inputs.js';
import { servers } from '../src/servers.js';
import { signedHeaders } from '../src/sign.js';

const set = (inputs) => {
  for (const [name, value] of Object.entries(inputs)) process.env[`INPUT_${name.toUpperCase()}`] = value;
};
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('INPUT_')) delete process.env[name];
});

test('fills in what was left out', () => {
  for (const name of Object.keys(servers)) {
    set({ server: name });
    const { image, port, buckets, keys } = readInputs();
    assert.deepEqual({ image, port, buckets, region: keys.region }, { image: servers[name].image, port: 9000, buckets: [], region: 'us-east-1' });
  }
});

test('reads several buckets', () => {
  set({ server: 'minio', buckets: 'one, two\n three' });
  assert.deepEqual(readInputs().buckets, ['one', 'two', 'three']);
});

test('takes a server the job already runs', () => {
  set({ target: 'http://localhost:9000' });
  const { title, target, port, keys } = readInputs();
  assert.deepEqual({ title, target, port, keys }, { title: 'localhost:9000', target: { host: '127.0.0.1', port: 9000 }, port: 9100, keys: undefined });
});

test('gives two jobs on one machine different containers', () => {
  set({ server: 'minio' });
  assert.notEqual(readInputs().container, readInputs().container);
});

test('explains inputs that cannot work', () => {
  const cases = [
    [{ server: 'toString' }, /must be one of: garage/],
    [{ server: '' }, /must be one of/],
    [{ server: 'garage', 'access-key': 'minioadmin' }, /Garage doesn't accept this access-key/],
    [{ server: 'garage', 'access-key': `GK${'a'.repeat(24)}`, 'secret-key': 'short' }, /secret-key/],
    [{ server: 'minio', buckets: 'Bad_Name' }, /can't be a bucket name/],
    [{ server: 'minio', port: '99999' }, /port must be/],
    [{ server: 'garage', region: 'x"\ny' }, /region can only/],
    [{ server: 'minio', 'fail-on-ignored': 'yes' }, /must be true or false/],
    [{ server: 'minio', target: 'http://localhost:9000' }, /not both/],
    [{ target: 'https://example.com' }, /plain address/],
    [{ target: 'localhost:9000' }, /plain address/],
    [{ target: 'http://localhost:9000', buckets: 'one' }, /buckets only works with server/],
  ];
  for (const [inputs, message] of cases) {
    set({ server: '', target: '', 'access-key': '', 'secret-key': '', buckets: '', port: '', region: '', 'fail-on-ignored': '', ...inputs });
    assert.throws(readInputs, message);
  }
});

test('signs a request the same way as another implementation', () => {
  // The signature was worked out separately in Python.
  const { authorization } = signedHeaders({
    method: 'PUT', url: 'http://127.0.0.1:9000/bucket/file', accessKey: 'AKIDEXAMPLE', secretKey: 'secret', region: 'us-east-1',
    body: 'ready', now: new Date('2026-12-31T09:30:00.123Z'),
  });
  assert.equal(authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261231/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=598203ff53ebe9e43c2fdcafee120eb9d535d477875072caa111588c8a343b47');
});

test('a message from elsewhere cannot give the runner a command', (t) => {
  const { mock } = t.mock.method(console, 'log', () => {});
  log('denied:\n::add-mask::a ##[add-mask]a');
  assert.deepEqual(mock.calls[0].arguments, ['denied: ::add-mask::a # #[add-mask]a']);
});
