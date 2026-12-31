// A small recorder that sits between your tests and the storage server.
// It passes every request on unchanged, so signatures stay valid, and writes one line of JSON about each.
// File contents, keys and signatures are never recorded.
import http from 'node:http';

// These describe one connection, not the request, so each side sets its own.
const CONNECTION_HEADERS = ['connection', 'keep-alive', 'proxy-connection'];

// Headers whose values the report needs. For all other x-amz headers only the name is kept.
const KEPT_VALUES = ['if-match', 'if-none-match'];
const MAX_BODY = 4096;

export function createProxy(server, record) {
  const agent = new http.Agent({ keepAlive: true });
  // Goes up by one each time a request arrives or an answer comes back.
  // Comparing these numbers shows which requests overlapped, and clocks can't disagree.
  let clock = 0;

  // No time limits: a slow upload is the test's business, not ours.
  const options = { keepAliveTimeout: 0, headersTimeout: 0, requestTimeout: 0, maxHeaderSize: 65536 };
  const recorder = http.createServer(options);
  recorder.on('request', (request, response) => pass(request, response));
  // Some programs ask "may I send the file?" first (Expect: 100-continue). The server has to answer
  // that, not us, because it may refuse and save the program a long upload.
  recorder.on('checkContinue', (request, response) => pass(request, response, true));
  return recorder;

  function pass(request, response, asksFirst = false) {
    const entry = describe(request);
    entry.begin = ++clock;
    let saved = false;
    const save = () => {
      if (saved) return;
      saved = true;
      record(entry);
    };

    const headers = withoutConnectionHeaders(request.rawHeaders);
    const hasLength = 'content-length' in request.headers || 'transfer-encoding' in request.headers;
    // Node would otherwise announce a body that isn't there.
    if (!hasLength && ['PUT', 'POST'].includes(request.method)) headers.push('Content-Length', '0');

    const forward = http.request({ ...server, agent, method: request.method, path: request.url, headers });

    let allowed = !asksFirst;
    forward.on('continue', () => {
      allowed = true;
      if (asksFirst) response.writeContinue();
    });
    if (asksFirst) forward.flushHeaders();

    forward.on('response', (answer) => {
      entry.end = ++clock;
      entry.status = answer.statusCode;
      if (answer.headers.etag) entry.etag = answer.headers.etag;

      let body = '';
      if (answerIsUseful(entry)) {
        answer.on('data', (chunk) => {
          if (body.length < MAX_BODY) body += chunk.toString('latin1').slice(0, MAX_BODY);
        });
      }
      answer.on('close', () => {
        Object.assign(entry, readAnswer(body));
        // The server stopped halfway, so the test must see a broken answer too.
        if (!answer.complete) response.destroy();
        // The server answered before it had the whole file, so it won't read the rest. Some programs
        // only look at the answer after sending everything, so take the rest and throw it away.
        if (!forward.writableFinished) {
          request.unpipe(forward);
          request.resume();
          forward.destroy();
        }
        save();
      });

      response.sendDate = false; // the server's own Date header is passed on
      if (!allowed) response.shouldKeepAlive = false; // it may or may not send its file now, so start fresh
      response.writeHead(answer.statusCode, answer.statusMessage, withoutConnectionHeaders(answer.rawHeaders));
      answer.pipe(response);
    });

    forward.on('error', (error) => {
      if (entry.status) return; // the answer had already started, and 'close' above deals with it
      // No answer. The server may still carry the request out later, so `end` stays empty.
      entry.status = 0;
      entry.code = response.destroyed ? 'ClientLeft' : error.code;
      save();
      if (!response.destroyed) {
        response.writeHead(502, { 'Content-Type': 'text/plain' });
        response.end(`storage-check: the storage server did not answer (${error.code})\n`);
      }
    });

    // The test gave up, so stop asking the server.
    response.on('close', () => {
      if (!response.writableFinished) forward.destroy(new Error('client left'));
    });
    request.on('error', () => {}); // followed by 'close' above
    request.pipe(forward);
  }
}

function describe(request) {
  const [path, ...rest] = request.url.split('?');
  const entry = { method: request.method, host: request.headers.host ?? '', path, query: [], options: [] };
  for (const name of new URLSearchParams(rest.join('?')).keys()) {
    // X-Amz-... in the address is a signature, not a feature.
    if (!/^x-amz-/i.test(name)) entry.query.push(name);
  }
  for (const [name, value] of Object.entries(request.headers)) {
    if (KEPT_VALUES.includes(name)) entry[name] = value;
    if (name.startsWith('x-amz-') || name === 'range') entry.options.push(name);
  }
  return entry;
}

function withoutConnectionHeaders(raw) {
  const kept = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (!CONNECTION_HEADERS.includes(raw[i].toLowerCase())) kept.push(raw[i], raw[i + 1]);
  }
  return kept;
}

// Errors explain themselves in the body. Copies and multipart uploads can also
// answer 200 with an error inside, and they put the new ETag in the body.
function answerIsUseful(entry) {
  if (entry.status >= 400) return true;
  return entry.options.includes('x-amz-copy-source') || (entry.method === 'POST' && entry.query.includes('uploadId'));
}

function readAnswer(body) {
  const found = {};
  const tag = (name) => body.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1];
  if (body.includes('<Error')) {
    found.code = tag('Code');
    found.message = tag('Message')?.slice(0, 300);
  } else if (tag('ETag')) {
    found.etag = tag('ETag').replaceAll('&quot;', '"').replaceAll('&#34;', '"');
  }
  return found;
}
