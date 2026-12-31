// Reads the inputs from the workflow file, and explains what is wrong when one can't work.
import { randomBytes } from 'node:crypto';
import { input } from './github.js';
import { newAccessKey, newSecretKey, servers } from './servers.js';

export function readInputs() {
  const common = { setEnv: yesOrNo('set-env', true), failOnIgnored: yesOrNo('fail-on-ignored', false) };
  if (input('target') && input('server')) throw new Error('Use either server or target, not both.');
  return input('target') ? { ...common, ...readTarget() } : { ...common, ...readServer() };
}

// A server the job has already started, such as one under `services:`.
function readTarget() {
  const target = URL.parse(input('target'));
  if (target?.protocol !== 'http:' || target.pathname !== '/') {
    throw new Error(`target must be a plain address such as http://localhost:9000. You wrote "${input('target')}".`);
  }
  for (const name of ['buckets', 'image', 'access-key', 'secret-key', 'region']) {
    if (input(name)) throw new Error(`${name} only works with server. With target, your job sets up the server itself.`);
  }
  // localhost can also mean ::1, which most containers don't listen on.
  const host = target.hostname === 'localhost' ? '127.0.0.1' : target.hostname.replace(/^\[|\]$/g, '');
  return { title: target.host, target: { host, port: Number(target.port || 80) }, port: readPort(9100) };
}

function readServer() {
  const name = input('server').toLowerCase();
  const server = Object.hasOwn(servers, name) ? servers[name] : undefined;
  if (!server) throw new Error(`server must be one of: ${Object.keys(servers).join(', ')}. You wrote "${name}".`);

  const keys = {
    accessKey: input('access-key') || newAccessKey(),
    secretKey: input('secret-key') || newSecretKey(),
    region: input('region') || 'us-east-1',
  };
  if (!/^[a-z0-9-]+$/.test(keys.region)) throw new Error('region can only have small letters, digits and dashes.');
  for (const [part, rule] of Object.entries(server.keys ?? {})) {
    if (!rule.test(keys[part])) {
      throw new Error(`${server.title} doesn't accept this ${part === 'accessKey' ? 'access-key' : 'secret-key'}. Leave it out to get one that works.`);
    }
  }
  const buckets = input('buckets').split(/[\s,]+/).filter(Boolean);
  const wrong = buckets.find((bucket) => !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket));
  if (wrong) throw new Error(`"${wrong}" can't be a bucket name. Use 3 to 63 small letters, digits, dots and dashes.`);
  return {
    title: server.title, server, keys, buckets, port: readPort(9000), madeSecret: !input('secret-key'),
    image: input('image') || server.image,
    // Random, because another job on the same machine may run the same server.
    container: `storage-check-${name}-${randomBytes(4).toString('hex')}`,
  };
}

function readPort(usual) {
  const port = Number(input('port') || usual);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be a number from 1 to 65535.');
  return port;
}

function yesOrNo(name, usual) {
  const value = input(name).toLowerCase();
  if (value && value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false. You wrote "${value}".`);
  return value ? value === 'true' : usual;
}
