// Stands in front of a server that ignores If-None-Match and If-Match, and refuses what the server should have refused.
// Only for this test: it knows only the files that were saved through it since it started.
// Usage: guard.js PORT SERVER_PORT
import http from 'node:http';

const [port, serverPort] = process.argv.slice(2).map(Number);
const etags = new Map(); // every file that exists, with its current ETag
const lines = new Map(); // requests that change the same file wait for each other

http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://x');
  const file = url.pathname;
  const body = [];
  for await (const part of request) body.push(part);
  const go = () => answer(request, response, url, file, Buffer.concat(body));
  if (['GET', 'HEAD'].includes(request.method)) return go();
  const turn = (lines.get(file) ?? Promise.resolve()).then(go, go);
  lines.set(file, turn);
}).listen(port, '127.0.0.1');

async function answer(request, response, url, file, body) {
  // Saving a whole file, or finishing one that was sent in parts
  const saves = (request.method === 'PUT' && !url.search.includes('partNumber') && file.split('/').length > 2) || (request.method === 'POST' && url.searchParams.has('uploadId'));
  if (saves) {
    const { 'if-none-match': onlyNew, 'if-match': onlySame } = request.headers;
    const bare = (etag) => etag?.replaceAll('"', '');
    if ((onlyNew === '*' && etags.has(file)) || (onlySame && bare(onlySame) !== bare(etags.get(file)))) {
      console.log(onlyNew ? 'If-None-Match: * on a file that exists' : 'If-Match with an old ETag');
      response.writeHead(412, { 'Content-Type': 'application/xml' });
      response.end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>');
      return;
    }
  }
  const { status, message, headers, data } = await pass(request, body);
  if (saves && status === 200) etags.set(file, headers.etag ?? data.toString().match(/<ETag>(.*?)<\/ETag>/)?.[1].replaceAll('&quot;', '"'));
  if (request.method === 'DELETE' && !url.search.includes('uploadId')) etags.delete(file);
  if (request.method === 'POST' && url.searchParams.has('delete')) for (const [, key] of body.toString().matchAll(/<Key>(.*?)<\/Key>/g)) etags.delete(`${file.replace(/\/$/, '')}/${key}`);
  response.writeHead(status, message, headers);
  response.end(data);
}

const pass = (request, body) => new Promise((resolve, reject) => {
  const onward = http.request({ host: '127.0.0.1', port: serverPort, method: request.method, path: request.url, headers: request.rawHeaders }, async (reply) => {
    const data = [];
    for await (const part of reply) data.push(part);
    resolve({ status: reply.statusCode, message: reply.statusMessage, headers: reply.headers, data: Buffer.concat(data) });
  });
  onward.on('error', reject);
  onward.end(body);
});
