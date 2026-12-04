import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readStatuslineInput, publishStatuslineFile } from './statusline-file.mjs';
import { parseCodexStatusCopy } from './codex-status-parser.mjs';
export { parseCodexStatusCopy, validCodexResetText, validateCodexCopySnapshot } from './codex-status-parser.mjs';
const fail = code => Object.assign(new Error(`Codex manual import: ${code}`), { code });

async function main() {
  const args = process.argv.slice(2);
  if (!(args.length === 2 && args[0] === '--output-file' && isAbsolute(args[1]))) throw fail('invalid_arguments');
  const snapshot = parseCodexStatusCopy(await readStatuslineInput(process.stdin), Date.now());
  await publishStatuslineFile(resolve(args[1]), snapshot);
  process.stdout.write('Allowmark · Codex manual import received\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const codes = ['invalid_arguments', 'invalid_input', 'input_limit', 'invalid_receipt_time', 'invalid_utf8', 'invalid_copy', 'unsupported_version', 'invalid_shape', 'stdin_failed', 'private_directory_required', 'private_file_required'];
    process.stderr.write(`${fail(codes.includes(error.code) ? error.code : 'publish_failed').message}\n`);
    process.exitCode = 1;
  });
}
