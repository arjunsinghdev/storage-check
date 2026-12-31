// Reads the inputs from the workflow file, and explains what is wrong when one can't work.
import { input } from './github.js';
import { newAccessKey, newSecretKey, servers } from './servers.js';

export function readInputs() {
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

  const port = Number(input('port') || 9000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be a number from 1 to 65535.');
  return {
    name, server, keys, buckets, port,
    image: input('image') || server.image,
    container: `storage-check-${name}-${port}`,
  };
}
