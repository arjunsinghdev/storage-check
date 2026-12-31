// Sits between your tests and the storage server. It copies every byte straight through, both ways,
// and hands a copy to a Conversation, which works out what was asked and answered.
// If the copy can't be understood, the report suffers, but your tests never notice.
import net from 'node:net';
import { Conversation } from './conversation.js';
import { PatientSocket } from './patient-socket.js';

export function createProxy(server, record) {
  // Goes up by one each time a request starts or an answer is complete.
  // Comparing these numbers shows which requests overlapped, and clocks can't disagree.
  let time = 0;
  const tick = () => ++time;

  return net.createServer({ allowHalfOpen: true, noDelay: true }, (client) => {
    const storage = new PatientSocket({ allowHalfOpen: true });
    const conversation = new Conversation(tick, record);

    // Read the copy before passing it on, so a request is noted before the server can act on it.
    client.on('data', (bytes) => conversation.asked(bytes));
    storage.on('data', (bytes) => conversation.answered(bytes));
    client.pipe(storage);
    storage.pipe(client);

    let clientLeft = false;
    client.on('end', () => (clientLeft = true));
    client.on('close', () => {
      clientLeft = true;
      storage.destroy();
    });
    storage.on('end', () => conversation.serverEnded());
    storage.on('close', () => {
      conversation.close(clientLeft ? 'ClientLeft' : 'ServerClosed');
      client.end();
      client.resume(); // the test may still be sending: take the rest, so it gets to read the answer
    });
    client.on('error', () => {}); // both are followed by 'close' above
    storage.on('error', () => {});

    storage.connect({ ...server, noDelay: true });
  });
}
