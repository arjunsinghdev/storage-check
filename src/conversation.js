// Turns the bytes of one connection into entries: what was asked, and what was answered.
//
// An entry never holds file contents, secret keys or signatures. It holds the address without its
// values, the names of the x-amz headers, the two conditions, and the server's error message.
import { createHash } from 'node:crypto';
import { MessageReader } from './message-reader.js';

const LONGEST_ANSWER = 8192;

export class Conversation {
  #tick;
  #record;
  #waiting = []; // requests without a complete answer, oldest first. Answers come in the same order.
  #requests;
  #answers;
  #broken = false; // the bytes made no sense, so we stopped reading
  #over; // why no more answers will come
  #asksFirst; // a request that waits for "100 Continue" before it sends its file

  constructor(tick, record) {
    this.#tick = tick;
    this.#record = record;
    this.#requests = new MessageReader(/^\S+ \S+ HTTP\/1\.[01]$/, (lines) => this.#startRequest(lines), () => {}, () => {});
    let answer;
    this.#answers = new MessageReader(
      /^HTTP\/1\.[01] \d{3}/,
      (lines) => {
        answer = this.#startAnswer(lines);
        return answer.length;
      },
      (bytes) => {
        if (answer.keep && answer.size < LONGEST_ANSWER) answer.body.push(bytes);
        answer.size += bytes.length;
      },
      () => this.#finishAnswer(answer),
    );
  }

  asked(bytes) {
    this.#read(this.#requests, bytes);
  }

  answered(bytes) {
    this.#read(this.#answers, bytes);
  }

  // True while only the end of the connection can tell that the answer is complete.
  get endsWithConnection() {
    return !this.#broken && this.#answers.untilClose;
  }

  serverEnded() {
    if (!this.#broken) this.#answers.close();
  }

  // Whatever is still waiting got no complete answer. The server may still carry it out later, so `end` stays empty.
  close(reason) {
    if (this.#over || this.#broken) return;
    this.#over = reason;
    for (const entry of this.#waiting) this.#recordUnanswered(entry);
    if (this.#requests.insideFirstLine) this.#record({ unreadable: 'Not a request' }); // HTTPS ends up here
  }

  #recordUnanswered(entry) {
    if (!entry.status || this.#over === 'ServerClosed') entry.code = this.#over;
    entry.status ??= 0;
    this.#record(entry);
  }

  #read(reader, bytes) {
    if (this.#broken) return;
    try {
      reader.read(bytes);
    } catch (error) {
      this.#broken = true;
      this.#record({ unreadable: error.message });
    }
  }

  #startRequest(lines) {
    const [method, address] = lines[0].split(' ');
    const headers = readHeaders(lines);
    const entry = { ...describe(method, address, headers), begin: this.#tick() };
    if (this.#over) this.#recordUnanswered(entry);
    else this.#waiting.push(entry);
    this.#asksFirst = /100-continue/i.test(headers.expect) ? entry : undefined;
    return bodyLength(headers) ?? 0;
  }

  #startAnswer(lines) {
    const status = Number(lines[0].slice(9, 12)); // HTTP/1.1 200 OK
    const headers = readHeaders(lines);
    // 100 Continue means "go on, send the file". The real answer comes later.
    if (status < 200) {
      this.#asksFirst = undefined;
      return { early: true, length: 0 };
    }

    // A server can also say something without being asked, such as "you waited too long".
    const entry = this.#waiting[0] ?? {};
    if (entry === this.#asksFirst) this.#requests.bodyMayBeMissing(); // refused, so the file may not be sent at all
    entry.status = status;
    if (headers.etag) entry.etag = headers.etag;
    const empty = entry.method === 'HEAD' || status === 204 || status === 304;
    return { entry, keep: bodyIsUseful(entry), body: [], size: 0, length: empty ? 0 : (bodyLength(headers) ?? 'until close') };
  }

  #finishAnswer({ early, entry, body }) {
    if (early || this.#waiting[0] !== entry) return;
    // Only now is it certain that the server is done: some send "200 OK" first and do the work after.
    entry.end = this.#tick();
    Object.assign(entry, readBody(Buffer.concat(body).toString()));
    this.#waiting.shift();
    this.#record(entry);
  }
}

function readHeaders(lines) {
  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[name] = Object.hasOwn(headers, name) ? `${headers[name]}, ${value}` : value;
  }
  return headers;
}

function bodyLength(headers) {
  if (/\bchunked$/i.test(headers['transfer-encoding'] ?? '')) return 'chunked';
  if (headers['content-length'] === undefined) return undefined;
  if (!/^\d+$/.test(headers['content-length'])) throw new Error('Not a length');
  return Number(headers['content-length']);
}

function describe(method, address, headers) {
  const [path, ...rest] = address.split('?');
  const entry = { method, host: headers.host ?? '', path, query: [], options: [] };
  for (const [name, value] of new URLSearchParams(rest.join('?'))) {
    // X-Amz-... in the address is a signature, not a feature.
    if (!/^x-amz-/i.test(name)) entry.query.push(name);
    if (name === 'uploadId') entry.upload = shortCode(value);
  }
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-amz-') || name === 'range' || /^x-(minio|rustfs)-force-delete$/.test(name)) entry.options.push(name);
  }
  for (const name of ['if-match', 'if-none-match']) {
    if (headers[name]) entry[name] = headers[name];
  }
  return entry;
}

// Errors explain themselves in the body. Copies and multipart uploads can also
// answer 200 with an error inside, and they put the new ETag in the body.
function bodyIsUseful({ status, method, options = [], query = [] }) {
  return status >= 400 || options.includes('x-amz-copy-source') || (method === 'POST' && (query.includes('uploadId') || query.includes('uploads')));
}

function readBody(body) {
  const tag = (name) => plainText(body.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1]);
  if (body.includes('<Error')) return { code: tag('Code') ?? 'Error', message: tag('Message')?.slice(0, 300) };
  return { ...(tag('ETag') && { etag: tag('ETag') }), ...(tag('UploadId') && { upload: shortCode(tag('UploadId')) }) };
}

// Enough to see which requests belong to the same multipart upload, without writing down its ID.
const shortCode = (id) => createHash('sha256').update(id).digest('base64url').slice(0, 12);

const plainText = (xml) => xml?.replaceAll(/&(?:quot|#34|#x22);/gi, '"').replaceAll('&apos;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
