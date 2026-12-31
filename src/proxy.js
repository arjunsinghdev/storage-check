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
  const open = new Set();

  const proxy = net.createServer({ allowHalfOpen: true, noDelay: true }, (client) => {
    const storage = new PatientSocket({ allowHalfOpen: true });
    const conversation = new Conversation(tick, record);
    open.add(conversation);

    // Read the copy before passing it on, so a request is noted before the server can act on it.
    client.on('data', (bytes) => conversation.asked(bytes));
    storage.on('data', (bytes) => conversation.answered(bytes));
    client.pipe(storage);
    storage.pipe(client);

    let first; // who stopped first
    let ended = false; // the server finished normally
    client.on('end', () => (first ??= 'ClientLeft'));
    client.on('error', () => {}); // followed by 'close'
    client.on('close', () => {
      first ??= 'ClientLeft';
      storage.destroy();
    });
    storage.on('end', () => {
      first ??= 'ServerClosed';
      ended = true;
      conversation.serverEnded();
    });
    storage.on('error', () => (first ??= 'ServerClosed')); // followed by 'close'
    storage.on('close', () => {
      conversation.close(first ?? 'ServerClosed');
      open.delete(conversation);
      // A cut answer without a length would look complete if we closed normally.
      if (!ended && conversation.endsWithConnection && !client.destroyed) client.write('', () => client.resetAndDestroy());
      else client.end();
      client.resume(); // the test may still be sending: take the rest, so it gets to read the answer
    });

    storage.connect({ ...server, noDelay: true });
  });
  // Notes the requests that are still waiting. The server may have carried them out.
  proxy.finish = () => open.forEach((conversation) => conversation.close('JobEnded'));
  return proxy;
}
