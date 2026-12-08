import fs from 'node:fs/promises';
import path from 'node:path';

/** Logical file bytes, without following symlinks into unrelated folders. */
export async function fileBytes(file: string): Promise<number> {
  const stat = await fs.lstat(file);
  if (!stat.isDirectory()) return stat.isFile() || stat.isSymbolicLink() ? stat.size : 0;
  let bytes = 0;
  for (const name of await fs.readdir(file)) bytes += await fileBytes(path.join(file, name));
  return bytes;
}

export async function measured(label: string, folder: string) {
  try { return { label, path: folder, bytes: await fileBytes(folder), error: null }; }
  catch (error) { return { label, path: folder, bytes: null, error: (error as Error).message }; }
}
