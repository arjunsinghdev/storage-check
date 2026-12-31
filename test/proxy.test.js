import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { afterEach, test } from 'node:test';
import { MessageReader } from '../src/message-reader.js';
import { createProxy } from '../src/proxy.js';

const open = [];
const sockets = new Set();
afterEach(() => {
  for (const server of open.splice(0)) server.close();
  for (const socket of sockets) socket.destroy();
  sockets.clear();
});

async function listen(server) {
  open.push(server);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// Starts a pretend storage server with the recorder in front of it.
async function setUp(handler) {
  const port = await listen(http.createServer(handler));
  const entries = [];
  const proxyPort = await listen(createProxy({ host: '127.0.0.1', port }, (entry) => entries.push(entry)));
  return { url: `http://127.0.0.1:${proxyPort}`, port: proxyPort, entries };
}

const saved = async (entries, number = 1) => {
  for (let i = 0; i < 200 && entries.length < number; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(entries.length, number);
};

test('passes the request on exactly as it was sent', async () => {
  let seen;
  const { port, entries } = await setUp((request, response) => {
    seen = { method: request.method, url: request.url, headers: request.rawHeaders };
    response.end('ok');
  });
  const socket = net.connect(port, '127.0.0.1');
  const headers = ['Host: b.localhost:9000', 'Authorization: AWS4 secret-signature', 'X-Amz-Meta-Name: caf\u00e9  two', 'x-amz-meta-a_b: 1', 'x-amz-meta-a_b: 2'];
  socket.write(Buffer.from(`GET /b/a%2Fb//c?x-id=GetObject&prefix=a+b%20c HTTP/1.1\r\n${headers.join('\r\n')}\r\nConnection: close\r\n\r\n`, 'latin1'));
  await once(socket, 'data');
  assert.equal(seen.url, '/b/a%2Fb//c?x-id=GetObject&prefix=a+b%20c');
  const pairs = headers.flatMap((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]);
  assert.deepEqual(seen.headers.slice(0, pairs.length), pairs);
  await saved(entries);
  assert.ok(!JSON.stringify(entries).includes('secret-signature'));
});

test('carries large files both ways without changing them', async () => {
  const { url } = await setUp((request, response) => request.pipe(response));
  const file = randomBytes(20 * 1024 * 1024);
  const answer = await fetch(`${url}/b/a`, { method: 'PUT', body: file });
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  assert.equal(hash(Buffer.from(await answer.arrayBuffer())), hash(file));
});

test('answers without a body keep their headers', async () => {
  const { url } = await setUp((request, response) => {
    response.writeHead(request.method === 'HEAD' ? 200 : 204, { 'Content-Length': request.method === 'HEAD' ? 1234 : 0, ETag: '"a"' });
    response.end();
  });
  const head = await fetch(`${url}/b/a`, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), '1234');
  assert.equal(head.headers.get('etag'), '"a"');
  assert.equal((await fetch(`${url}/b/a`, { method: 'DELETE' })).status, 204);
});

test('records what the report needs, and no signatures', async () => {
  const { url, entries } = await setUp((request, response) => {
    response.writeHead(501, { 'Content-Type': 'application/xml' });
    response.end('<Error><Code>NotImplemented</Code><Message>No tags here</Message></Error>');
  });
  await fetch(`${url}/b/a?tagging&X-Amz-Signature=secret`, { method: 'PUT', body: 'x', headers: { 'If-None-Match': '*', 'x-amz-acl': 'private' } }).then((answer) => answer.text());
  await saved(entries);
  const { host, ...rest } = entries[0];
  assert.deepEqual(rest, {
    method: 'PUT', path: '/b/a', query: ['tagging'], options: ['x-amz-acl'], 'if-none-match': '*',
    begin: 1, end: 2, status: 501, code: 'NotImplemented', message: 'No tags here',
  });
});

test('reads the ETag, or a hidden error, from the body of a copy or multipart upload', async () => {
  const { url, entries } = await setUp((request, response) => {
    response.end(request.method === 'POST' ? '<Error><Code>InternalError</Code></Error>' : '<CopyObjectResult><ETag>&quot;abc&quot;</ETag></CopyObjectResult>');
  });
  await fetch(`${url}/b/a`, { method: 'PUT', headers: { 'x-amz-copy-source': '/b/c' } }).then((answer) => answer.text());
  await fetch(`${url}/b/a?uploadId=1`, { method: 'POST' }).then((answer) => answer.text());
  await saved(entries, 2);
  assert.equal(entries[0].etag, '"abc"');
  assert.deepEqual([entries[1].status, entries[1].code], [200, 'InternalError']);
});

test('shows which requests overlapped', async () => {
  const waiting = [];
  const { url, entries } = await setUp((request, response) => {
    waiting.push(response);
    if (waiting.length === 2) for (const each of waiting) each.end();
  });
  await Promise.all([fetch(`${url}/b/1`), fetch(`${url}/b/2`)]);
  await saved(entries, 2);
  assert.ok(entries[0].begin < entries[1].end && entries[1].begin < entries[0].end);
});

test('when the server is gone, the test sees a cut connection', async () => {
  const entries = [];
  const port = await listen(createProxy({ host: '127.0.0.1', port: 1 }, (entry) => entries.push(entry)));
  await assert.rejects(fetch(`http://127.0.0.1:${port}/b/a`));
  await saved(entries);
  assert.deepEqual([entries[0].status, entries[0].end, entries[0].code], [0, undefined, 'ServerClosed']);
});

test('a test that gives up early is recorded as having no answer', async () => {
  let serverSawIt;
  const gone = new Promise((done) => (serverSawIt = done));
  const { url, entries } = await setUp((request, response) => response.on('close', serverSawIt));
  await assert.rejects(fetch(`${url}/b/a`, { method: 'PUT', body: 'x', signal: AbortSignal.timeout(100) }));
  await gone;
  await saved(entries);
  assert.deepEqual([entries[0].status, entries[0].end, entries[0].code], [0, undefined, 'ClientLeft']);
});

test('an answer that breaks off halfway breaks off for the test too', async () => {
  const { url, entries } = await setUp((request, response) => {
    response.writeHead(200, { 'Content-Length': 1000 });
    response.write('half');
    setTimeout(() => response.destroy(), 20);
  });
  await assert.rejects(fetch(`${url}/b/a`).then((answer) => answer.text()));
  await saved(entries);
});

test('an early refusal reaches the test while it is still uploading', async () => {
  const { url } = await setUp((request, response) => {
    response.writeHead(412);
    response.end();
  });
  const answer = await fetch(`${url}/b/a`, { method: 'PUT', body: randomBytes(5 * 1024 * 1024) });
  assert.equal(answer.status, 412);
});

// Some programs send the whole file before they look at the answer. A server that refuses early
// stops reading, so the recorder has to take the rest of the file or both sides wait forever.
test('an early refusal does not hang a program that uploads first and reads later', { timeout: 10_000 }, async () => {
  const { port, entries } = await setUp((request, response) => {
    response.writeHead(412);
    response.end('no');
  });
  const file = randomBytes(20 * 1024 * 1024);
  const socket = net.connect(port, '127.0.0.1');
  socket.pause();
  socket.write(`PUT /b/a HTTP/1.1\r\nHost: x\r\nContent-Length: ${file.length}\r\n\r\n`);
  await new Promise((done) => socket.write(file, done));
  socket.write('GET /b/next HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  let answers = '';
  for await (const chunk of socket) answers += chunk;
  assert.equal(answers.match(/HTTP\/1.1 412/g).length, 2); // the connection still works for the next request
  await saved(entries, 2);
});

test('a program that asks before uploading gets the answer of the server, not ours', { timeout: 10_000 }, async () => {
  const server = http.createServer((request, response) => request.resume().on('end', () => response.end('saved')));
  server.on('checkContinue', (request, response) => {
    if (request.url === '/b/refused') return response.writeHead(412).end();
    response.writeContinue();
    server.emit('request', request, response);
  });
  const entries = [];
  const port = await listen(createProxy({ host: '127.0.0.1', port: await listen(server) }, (entry) => entries.push(entry)));
  const upload = async (path) => {
    let asked = false;
    const request = http.request({ port, path, method: 'PUT', headers: { Expect: '100-continue', 'Content-Length': 5 } });
    request.on('continue', () => {
      asked = true;
      request.end('hello');
    });
    request.flushHeaders();
    const [response] = await once(request, 'response');
    response.resume();
    request.destroy();
    return [response.statusCode, asked];
  };
  assert.deepEqual(await upload('/b/new'), [200, true]);
  assert.deepEqual(await upload('/b/refused'), [412, false]);
  await saved(entries, 2);
});

test('a server that cuts the connection during an upload does not hang the test', { timeout: 10_000 }, async () => {
  const entries = [];
  const server = net.createServer((socket) => socket.on('error', () => {}).once('data', () => socket.resetAndDestroy()));
  const port = await listen(createProxy({ host: '127.0.0.1', port: await listen(server) }, (entry) => entries.push(entry)));
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(`PUT /b/a HTTP/1.1\r\nHost: x\r\nContent-Length: ${20 * 1024 * 1024}\r\n\r\n`);
  socket.write(randomBytes(20 * 1024 * 1024));
  await new Promise((done) => socket.on('close', done));
  await saved(entries);
  assert.equal(entries[0].status, 0);
});

// Windows throws the answer away together with the connection, so this only works on Linux and Mac.
test('a refusal gets through even when the server then cuts the connection', { skip: process.platform === 'win32', timeout: 20_000 }, async () => {
  const refuse = 'HTTP/1.1 412 Precondition Failed\r\nContent-Length: 2\r\nConnection: close\r\n\r\nno';
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.pause();
      socket.write(refuse, () => socket.destroy()); // most of the upload is still unread
    });
  });
  const entries = [];
  const port = await listen(createProxy({ host: '127.0.0.1', port: await listen(server) }, (entry) => entries.push(entry)));
  const file = randomBytes(20 * 1024 * 1024);
  for (let i = 1; i <= 20; i++) {
    const socket = net.connect(port, '127.0.0.1');
    let answer = '';
    socket.on('error', () => {}).on('data', (chunk) => (answer += chunk));
    socket.write(`PUT /b/a HTTP/1.1\r\nHost: x\r\nContent-Length: ${file.length}\r\nConnection: close\r\n\r\n`);
    socket.write(file);
    await new Promise((done) => socket.on('close', done));
    assert.match(answer, /^HTTP\/1.1 412/, `try ${i}`);
    await saved(entries, i);
    assert.equal(entries.at(-1).status, 412);
  }
});

// Findings from a review of the first version, which rebuilt each request instead of copying it.
const raw = async (port, text) => {
  const socket = net.connect(port, '127.0.0.1');
  let answer = '';
  socket.on('data', (chunk) => (answer += chunk)).write(text);
  await new Promise((done) => socket.on('close', done));
  return answer;
};

test('copies every byte of the request and the answer', async () => {
  const request = [
    'PUT /b/\u65e5\u672c?x=1 HTTP/1.1', 'Content-Length: 3', 'Content-Disposition: attachment; filename="\u65e5\u672c caf\u00e9.txt"', 'hOsT:x',
    'x-amz-meta-a_b: 1', 'x-amz-meta-a_b:  2 ', 'Trailer: X-T', 'Connection: close', '', 'abc',
  ].join('\r\n');
  const answer = 'HTTP/1.1 200 F\u00efne\r\nTrailer: X-T\r\nContent-Length: 2\r\nx-ODD: \u65e5\r\n\r\nok';
  let seen = '';
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      seen += chunk;
      if (seen.endsWith('abc')) socket.end(answer);
    });
  });
  const entries = [];
  const port = await listen(createProxy({ host: '127.0.0.1', port: await listen(server) }, (entry) => entries.push(entry)));
  assert.equal(await raw(port, request), answer);
  assert.equal(seen, request);
  await saved(entries);
  assert.deepEqual([entries[0].path, entries[0].status], ['/b/\u65e5\u672c', 200]);
});

test('reads chunked bodies and several requests on one connection', async () => {
  const { port, entries } = await setUp((request, response) => {
    request.resume().on('end', () => {
      response.write('part one, ');
      response.end('part two'); // no length given, so Node sends it in chunks
    });
  });
  const chunked = (path, last) => `PUT ${path} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n${last}\r\n5;note=x\r\nGET /\r\n3\r\n\r\n\n\r\n0\r\nX-Sum: 1\r\n\r\n`;
  await raw(port, chunked('/b/1', '') + 'HEAD /b/2 HTTP/1.1\r\nHost: x\r\n\r\n' + chunked('/b/3', 'Connection: close\r\n'));
  await saved(entries, 3);
  assert.deepEqual(entries.map((entry) => [entry.method, entry.path, entry.status]), [['PUT', '/b/1', 200], ['HEAD', '/b/2', 200], ['PUT', '/b/3', 200]]);
});

test('an answer only counts once it is complete', async () => {
  let finish;
  const { url, entries } = await setUp((request, response) => {
    if (request.method === 'GET') return response.end();
    response.writeHead(200).flushHeaders(); // "200 OK" first, the work after
    finish = () => response.end('<CompleteMultipartUploadResult/>');
  });
  const slow = await fetch(`${url}/b/slow?uploadId=1`, { method: 'POST' });
  await fetch(`${url}/b/quick`);
  finish();
  await slow.text();
  await saved(entries, 2);
  const [quick, late] = entries;
  assert.ok(late.begin < quick.begin && quick.end < late.end);
});

test('traffic it cannot read still gets through, and is reported', async () => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  const entries = [];
  const port = await listen(createProxy({ host: '127.0.0.1', port: await listen(echo) }, (entry) => entries.push(entry)));
  const socket = net.connect(port, '127.0.0.1');
  socket.end('\u0016\u0003 this is not HTTP\n and neither is this\n');
  let answer = '';
  for await (const chunk of socket) answer += chunk;
  assert.equal(answer, '\u0016\u0003 this is not HTTP\n and neither is this\n');
  await saved(entries);
  assert.ok(entries[0].unreadable);
});

test('a message split at every possible place reads the same', () => {
  const heads = [];
  const text = Buffer.from('\r\nPUT /\u65e5 HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\na\r\n0123456789\r\n0\r\n\r\nGET /2 HTTP/1.1\r\n\r\n');
  for (let cut = 0; cut <= text.length; cut++) {
    const lines = [];
    let body = '';
    let ends = 0;
    const reader = new MessageReader(/HTTP/, (head) => (lines.push(...head), head.length > 1 ? 'chunked' : 0), (part) => (body += part), () => (ends += 1));
    reader.read(text.subarray(0, cut));
    reader.read(text.subarray(cut));
    heads.push(JSON.stringify([lines, body, ends]));
  }
  assert.deepEqual([...new Set(heads)], [JSON.stringify([['PUT /\u65e5 HTTP/1.1', 'Transfer-Encoding: chunked', 'GET /2 HTTP/1.1'], '0123456789', 2])]);
});

test('HTTPS is noticed, not silently missed', async () => {
  const server = net.createServer((socket) => socket.once('data', () => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')));
  const entries = [];
  const port = await listen(createProxy({ host: '127.0.0.1', port: await listen(server) }, (entry) => entries.push(entry)));
  await assert.rejects(fetch(`https://127.0.0.1:${port}/b/a`));
  await saved(entries);
  assert.ok(entries[0].unreadable);
});

// Findings from the first review of the published version.
const pretend = async (onConnection) => {
  const entries = [];
  const server = net.createServer((socket) => onConnection(socket.on('error', () => {})));
  const port = await listen(createProxy({ host: '127.0.0.1', port: await listen(server) }, (entry) => entries.push(entry)));
  return { port, entries };
};
const answer = (status, extra = '') => `HTTP/1.1 ${status} X\r\nContent-Length: 0\r\n${extra}\r\n`;

test('sees the next request when a refused file was never sent', async () => {
  for (const length of ['Content-Length: 5000', 'Transfer-Encoding: chunked']) {
    const { port, entries } = await pretend((socket) => socket.on('data', (text) => socket.write(answer(String(text).startsWith('PUT') ? 404 : 204))));
    const socket = net.connect(port, '127.0.0.1');
    socket.write(`PUT /missing/f HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\n${length}\r\n\r\n`);
    await once(socket, 'data');
    socket.write('DELETE /b/lock HTTP/1.1\r\nHost: x\r\n\r\n');
    await once(socket, 'data');
    await saved(entries, 2);
    assert.deepEqual(entries.map((entry) => [entry.method, entry.status]), [['PUT', 404], ['DELETE', 204]]);
  }
});

test('a refused file that is sent anyway is not read as a request', async () => {
  const { port, entries } = await pretend((socket) => socket.once('data', () => socket.write(answer(404))));
  const socket = net.connect(port, '127.0.0.1');
  socket.write('PUT /b/f HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 26\r\n\r\n');
  await once(socket, 'data');
  socket.write('hello GET /b/x HTTP/1.1\r\n\r');
  socket.end('GET /b/next HTTP/1.1\r\nHost: x\r\n\r\n');
  await saved(entries, 2);
  assert.deepEqual(entries.map((entry) => entry.path), ['/b/f', '/b/next']);
});

test('says who closed the connection', async () => {
  for (const reply of ['', 'HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nhalf']) {
    const { port, entries } = await pretend((socket) => socket.once('data', () => socket.end(reply)));
    await assert.rejects(fetch(`http://127.0.0.1:${port}/b/a`).then((response) => response.text()));
    await saved(entries);
    assert.equal(entries[0].code, 'ServerClosed');
  }
});

test('a cut answer without a length does not look complete', async () => {
  const cut = (how) => pretend((socket) => socket.once('data', () => socket.write('HTTP/1.0 200 OK\r\n\r\nhalf of the file', () => setTimeout(() => socket[how](), 50))));
  const read = ({ port }) => new Promise((done) => {
    const get = http.get({ host: '127.0.0.1', port, path: '/b/a' }, (response) => response.resume().on('end', () => done('complete')).on('error', () => done('cut')));
    get.on('error', () => done('cut'));
  });
  assert.equal(await read(await cut('resetAndDestroy')), 'cut');
  assert.equal(await read(await cut('end')), 'complete');
});

test('an answer nobody asked for is left out', async () => {
  const { port, entries } = await pretend((socket) => socket.once('data', () => socket.write(`${answer(200)}HTTP/1.1 408 Too slow\r\nConnection: close\r\n\r\n`)));
  const socket = net.connect(port, '127.0.0.1');
  socket.write('GET /b/a HTTP/1.1\r\nHost: x\r\n\r\n');
  await once(socket, 'data');
  await new Promise((done) => setTimeout(done, 50));
  socket.end('DELETE /b/lock HTTP/1.1\r\nHost: x\r\n\r\n');
  await saved(entries, 1);
  socket.destroy();
  await saved(entries, 2);
  assert.deepEqual(entries.map((entry) => [entry.method, entry.status]), [['GET', 200], ['DELETE', 0]]);
});

test('a request that breaks off in its headers changed nothing', async () => {
  const { port, entries } = await setUp((request, response) => response.end());
  net.connect(port, '127.0.0.1').end('PUT /b/a HTTP/1.1\r\nHost: x\r\nX-Half: ');
  await fetch(`http://127.0.0.1:${port}/b/a`);
  await saved(entries);
  assert.equal(entries[0].method, 'GET');
});
