// Sends one signed request to an S3 server. Used only to get the server ready, never for your tests.
// The signing steps are AWS Signature Version 4:
// https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html
import { createHash, createHmac } from 'node:crypto';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const hmac = (key, text) => createHmac('sha256', key).update(text).digest();

export function signedHeaders({ method, url, accessKey, secretKey, region, body = '', now = new Date() }) {
  const { host, pathname } = new URL(url);
  const time = now.toISOString().replace(/[-:]|\.\d+/g, ''); // 20261231T093000Z
  const day = time.slice(0, 8);
  const headers = { host, 'x-amz-content-sha256': sha256(body), 'x-amz-date': time };

  // 1. Write the request in one fixed form, so both sides sign exactly the same text.
  const names = Object.keys(headers).sort().join(';');
  const lines = Object.keys(headers).sort().map((name) => `${name}:${headers[name]}\n`).join('');
  const request = [method, pathname, '', lines, names, headers['x-amz-content-sha256']].join('\n');

  // 2. Make a key that only works for this day, region and service, then sign with it.
  const scope = `${day}/${region}/s3/aws4_request`;
  const key = [day, region, 's3', 'aws4_request'].reduce(hmac, `AWS4${secretKey}`);
  const signature = hmac(key, ['AWS4-HMAC-SHA256', time, scope, sha256(request)].join('\n')).toString('hex');

  headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names}, Signature=${signature}`;
  return headers;
}

export async function send(method, url, keys, body = '') {
  const { host, ...headers } = signedHeaders({ method, url, body, ...keys }); // fetch sets Host itself
  const response = await fetch(url, { method, headers, body: body || undefined, signal: AbortSignal.timeout(10_000) });
  return { status: response.status, text: await response.text() };
}
