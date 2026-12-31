// start.js runs this as a separate process, so the recorder keeps going while your tests run.
// Usage: node recorder.js LISTEN_PORT SERVER_HOST SERVER_PORT LOG_FILE
import { openSync, writeSync } from 'node:fs';
import { createProxy } from './proxy.js';

const [listenPort, host, serverPort, logFile] = process.argv.slice(2);
const log = openSync(logFile, 'a');
const save = (entry) => writeSync(log, JSON.stringify(entry) + '\n');

const proxy = createProxy({ host, port: Number(serverPort) }, save);
// The job is over. finish.js waits for this process to end before it reads the file.
process.on('SIGTERM', () => {
  proxy.finish();
  process.exit();
});
proxy.on('error', (error) => process.send({ error: error.code }, () => process.exit(1)));
// No address given, so containers can reach it too, the same as with GitHub's own `services:`.
proxy.listen(Number(listenPort), () => process.send({ ready: true }));
