// The servers this action can start. Each image is pinned, so a run today and a run next month test
// the same thing. The `image` input replaces it.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { docker } from './docker.js';

export const servers = {
  garage: {
    title: 'Garage',
    image: 'dxflrs/garage:v2.6.0',
    port: 3900,
    options: ({ folder, region }) => ['--tmpfs', '/tmp', '-v', `${garageConfig(folder, region)}:/etc/garage.toml:ro`],
    setUp: setUpGarage,
    // Garage only takes keys in its own format.
    keys: { accessKey: /^GK[0-9a-f]{24}$/, secretKey: /^[0-9a-f]{64}$/ },
    conditions: 'Garage lists this as a [known limit](https://garagehq.deuxfleurs.fr/documentation/reference-manual/known-issues/) that its design rules out.',
  },
  seaweedfs: {
    title: 'SeaweedFS',
    image: 'chrislusf/seaweedfs:4.40',
    port: 8333,
    options: ({ accessKey, secretKey }) => ['-e', `AWS_ACCESS_KEY_ID=${accessKey}`, '-e', `AWS_SECRET_ACCESS_KEY=${secretKey}`],
    command: ['mini', '-dir=/data'],
  },
  rustfs: {
    title: 'RustFS',
    image: 'rustfs/rustfs:1.1.0',
    port: 9000,
    options: ({ accessKey, secretKey, region }) => ['-e', `RUSTFS_ACCESS_KEY=${accessKey}`, '-e', `RUSTFS_SECRET_KEY=${secretKey}`, '-e', `RUSTFS_REGION=${region}`],
  },
  versitygw: {
    title: 'Versity Gateway',
    image: 'versity/versitygw:v1.12.0',
    port: 7070,
    options: ({ accessKey, secretKey, region }) => ['--tmpfs', '/data', '-e', `ROOT_ACCESS_KEY=${accessKey}`, '-e', `ROOT_SECRET_KEY=${secretKey}`, '-e', `VGW_REGION=${region}`],
    command: ['posix', '/data'],
  },
  minio: {
    title: 'MinIO (community build)',
    // MinIO stopped publishing its own free images in October 2025. This one is built by the Pigsty project.
    image: 'pgsty/minio:RELEASE.2026-08-04T00-00-00Z',
    port: 9000,
    options: ({ accessKey, secretKey }) => ['-e', `MINIO_ROOT_USER=${accessKey}`, '-e', `MINIO_ROOT_PASSWORD=${secretKey}`],
    command: ['server', '/data'],
  },
};

// Random keys that every server accepts, including Garage.
export const newAccessKey = () => `GK${randomBytes(12).toString('hex')}`;
export const newSecretKey = () => randomBytes(32).toString('hex');

function garageConfig(folder, region) {
  const file = join(folder, 'garage.toml');
  writeFileSync(file, `metadata_dir = "/tmp/meta"
data_dir = "/tmp/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "${randomBytes(32).toString('hex')}"
[s3_api]
s3_region = "${region}"
api_bind_addr = "[::]:3900"
root_domain = ".localhost"
`);
  return file;
}

// Garage starts empty: it needs to be told which disk to use and which keys to accept.
async function setUpGarage(container, { accessKey, secretKey }) {
  const garage = (...args) => docker('exec', container, '/garage', ...args);
  const [node] = (await garage('node', 'id', '-q')).split('@');
  await garage('status'); // fails until the server is ready, and the caller tries again
  if ((await garage('layout', 'show')).includes('No nodes currently have a role')) {
    await garage('layout', 'assign', '-z', 'dc1', '-c', '1G', node);
    await garage('layout', 'apply', '--version', '1');
  }
  if (!(await garage('key', 'list')).includes(accessKey)) await garage('key', 'import', '--yes', '-n', 'storage-check', accessKey, secretKey);
  await garage('key', 'allow', '--create-bucket', 'storage-check');
}
