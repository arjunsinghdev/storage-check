// A connection that still reads the server's answer after the server has stopped listening.
//
// A server may refuse an upload early: it answers, then cuts the connection while we are still
// sending. The answer has arrived, but Node drops it, because a failed write closes the whole socket.
// Here a failed write only ends the sending half. Reading goes on until the server's side ends too.
import http from 'node:http';
import net from 'node:net';

const CUT = ['EPIPE', 'ECONNRESET', 'ECONNABORTED'];

class PatientSocket extends net.Socket {
  #cut = false;

  #afterWrite(callback) {
    return (error) => {
      if (!CUT.includes(error?.code)) return callback(error);
      this.#cut = true;
      callback(); // as if it was sent: nobody will read it anyway
    };
  }

  _write(chunk, encoding, callback) {
    if (this.#cut) return callback();
    super._write(chunk, encoding, this.#afterWrite(callback));
  }

  _writev(chunks, callback) {
    if (this.#cut) return callback();
    super._writev(chunks, this.#afterWrite(callback));
  }
}

export class PatientAgent extends http.Agent {
  createConnection(options) {
    return new PatientSocket(options).connect(options);
  }
}
