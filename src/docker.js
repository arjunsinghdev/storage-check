import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function runDocker(args) {
  try {
    return await run('docker', args, { maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Docker is not installed here. Use a Linux runner that has it.');
    throw new Error(error.stderr?.trim() || error.message);
  }
}

export async function docker(...args) {
  return (await runDocker(args)).stdout.trim();
}

export async function containerLogs(name, lines) {
  const { stdout, stderr } = await runDocker(['logs', '--tail', String(lines), name]);
  return `${stdout}${stderr}`.trim();
}
