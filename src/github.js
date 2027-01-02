// The few things a GitHub Action needs to tell the runner. GitHub reads them from files it names in
// environment variables: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim();
export const savedState = (name) => process.env[`STATE_${name}`] ?? '';

export const setOutput = (name, value) => append('GITHUB_OUTPUT', name, value);
export const setVariable = (name, value) => append('GITHUB_ENV', name, value);
export const saveState = (name, value) => append('GITHUB_STATE', name, value);
export const writeSummary = (markdown) => appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);

function append(file, name, value) {
  const end = randomUUID(); // a marker the value can't contain
  appendFileSync(process.env[file], `${name}<<${end}\n${value}\n${end}\n`);
}

// So that no text from elsewhere is read as a command to the runner: "::" counts at the start of a line, "##[" anywhere.
export const log = (text) => console.log(text.replaceAll(/[\r\n]+/g, ' ').replaceAll('##[', '# #['));
export const hideInLogs = (secret) => console.log(`::add-mask::${secret}`);

// kind is "warning" or "error". It shows up at the top of the run's page.
export function annotate(kind, title, message) {
  const safe = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.log(`::${kind} title=${safe(title).replaceAll(':', '%3A').replaceAll(',', '%2C')}::${safe(message)}`);
}

export function logGroup(title, text) {
  const stop = randomUUID(); // so that nothing in the text is read as a command to the runner
  console.log(`::group::${title}\n::stop-commands::${stop}\n${text}\n::${stop}::\n::endgroup::`);
}
