import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function docker(...args) {
  const { stdout } = await run('docker', args, { maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

export async function containerLogs(name, lines) {
  const { stdout, stderr } = await run('docker', ['logs', '--tail', String(lines), name], { maxBuffer: 64 * 1024 * 1024 });
  return `${stdout}${stderr}`.trim();
}
