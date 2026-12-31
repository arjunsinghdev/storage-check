// Finds where each HTTP/1.1 message starts and ends in a stream of bytes.
//
// A message is a first line, headers, an empty line and a body. The headers say how long the body is:
// a number of bytes, "chunked" (pieces that each start with their own length), or until the connection closes.
const NEW_LINE = 10;
const LONGEST_LINE = 1024 * 1024;

export class MessageReader {
  #firstLine;
  #onHead;
  #onBody;
  #onEnd;
  #next = 'first line'; // what we are waiting for
  #line = []; // pieces of a line that hasn't ended yet
  #lineLength = 0;
  #head = [];
  #left = 0; // bytes of the body, or of this chunk, still to come

  // firstLine is what a message has to start with.
  // onHead gets the lines of the head and returns the length of the body: a number, 'chunked' or 'until close'.
  constructor(firstLine, onHead, onBody, onEnd) {
    this.#firstLine = firstLine;
    this.#onHead = onHead;
    this.#onBody = onBody;
    this.#onEnd = onEnd;
  }

  read(bytes) {
    while (bytes.length) {
      if (this.#next === 'body' || this.#next === 'chunk') bytes = this.#readBody(bytes);
      else if (this.#next === 'until close') {
        this.#onBody(bytes);
        return;
      } else bytes = this.#readLine(bytes);
    }
  }

  get insideHead() {
    return this.#next === 'headers' || (this.#next === 'first line' && this.#lineLength > 0);
  }

  // The connection closed, which is how some answers end.
  close() {
    if (this.#next === 'until close') this.#finish();
  }

  #readBody(bytes) {
    const part = bytes.subarray(0, this.#left);
    this.#left -= part.length;
    this.#onBody(part);
    if (!this.#left) {
      if (this.#next === 'chunk') this.#next = 'end of chunk';
      else this.#finish();
    }
    return bytes.subarray(part.length);
  }

  #readLine(bytes) {
    const end = bytes.indexOf(NEW_LINE);
    const part = end < 0 ? bytes : bytes.subarray(0, end);
    this.#line.push(part);
    this.#lineLength += part.length;
    if (this.#lineLength > LONGEST_LINE) throw new Error('A line never ended');
    if (end < 0) return bytes.subarray(bytes.length);

    const line = Buffer.concat(this.#line).toString().replace(/\r$/, '');
    this.#line = [];
    this.#lineLength = 0;
    this.#takeLine(line);
    return bytes.subarray(end + 1);
  }

  #takeLine(line) {
    if (this.#next === 'first line') {
      if (!line) return; // an extra empty line between messages is allowed
      if (!this.#firstLine.test(line)) throw new Error('Not HTTP/1.1');
      this.#head = [line];
      this.#next = 'headers';
    } else if (this.#next === 'headers') {
      if (line) this.#head.push(line);
      else this.#startBody(this.#onHead(this.#head));
    } else if (this.#next === 'chunk size') {
      if (!/^[0-9a-f]+\s*(;|$)/i.test(line)) throw new Error('Not a chunk size');
      this.#left = parseInt(line, 16);
      this.#next = this.#left ? 'chunk' : 'trailers';
    } else if (this.#next === 'end of chunk') {
      this.#next = 'chunk size';
    } else if (!line) {
      this.#finish(); // the empty line after the trailers
    }
  }

  #startBody(length) {
    if (length === 'chunked') this.#next = 'chunk size';
    else if (length === 'until close') this.#next = 'until close';
    else if (length > 0) {
      this.#left = length;
      this.#next = 'body';
    } else this.#finish();
  }

  #finish() {
    this.#next = 'first line';
    this.#onEnd();
  }
}
