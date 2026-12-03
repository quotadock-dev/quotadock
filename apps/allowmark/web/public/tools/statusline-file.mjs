import { open, lstat, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const fail = code => Object.assign(new Error(code), { code });
const check = (ok, code) => { if (!ok) throw fail(code); };

// Shared only by passive statusline hooks. No credentials, provider calls or raw persistence.
export async function readStatuslineInput(stream) {
  const chunks = [];
  let size = 0;
  const deadline = setTimeout(() => stream.destroy(fail('stdin_timeout')), 2000);
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      check(size <= 65536, 'input_limit');
      chunks.push(chunk);
    }
  } catch (error) { throw fail(error.code === 'input_limit' ? 'input_limit' : 'stdin_failed'); }
  finally { clearTimeout(deadline); }
  return Buffer.concat(chunks, size);
}

export async function publishStatuslineFile(file, snapshot) {
  const directory = await lstat(dirname(file));
  check(directory.isDirectory() && !directory.isSymbolicLink() && directory.uid === process.getuid?.() && !(directory.mode & 0o077), 'private_directory_required');
  try {
    const previous = await lstat(file);
    check(previous.isFile() && !previous.isSymbolicLink() && previous.uid === process.getuid?.() && !(previous.mode & 0o077), 'private_file_required');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = await open(temporary, 'wx', 0o600);
    try { await fd.writeFile(JSON.stringify(snapshot)); await fd.sync(); }
    finally { await fd.close(); }
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
