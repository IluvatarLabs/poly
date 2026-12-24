// Image files read from the disk for a message or the page: one the user chose, one Codex generated.
import fs from 'node:fs';
import path from 'node:path';
import { codexHome, refusedPaths } from '../../server/explorer.ts';
import { IMAGE_BYTES, IMAGE_TYPES, TOO_LARGE, imageExtension, invalid } from './engine-types.ts';

/** An image chosen by its absolute path: its real path and its type, read from its first bytes (refusing protected paths). */
export async function imageAt(chosen: unknown): Promise<{ real: string; extension: string }> {
  if (typeof chosen !== 'string' || !path.isAbsolute(chosen)) throw invalid('Give the image by its absolute path.');
  let real: string;
  try { real = await fs.promises.realpath(chosen); } catch { throw invalid(`There is no file at ${chosen}.`); }
  if (refusedPaths([chosen, real]).length) throw invalid('Poly does not read that file: it is private or a key.');
  const stat = await fs.promises.stat(real);
  if (!stat.isFile()) throw invalid(`${chosen} is not a file.`);
  const handle = await fs.promises.open(real, 'r');
  const head = Buffer.alloc(32);
  try { await handle.read(head, 0, head.length, 0); } finally { await handle.close(); }
  const extension = imageExtension(head.subarray(0, Math.min(head.length, stat.size)));
  if (!extension) throw invalid('That file is not a PNG, JPEG, GIF or WebP image.');
  return { real, extension };
}

/** An image's bytes to carry whole in one request (`IMAGE_BYTES`). */
async function imageBytes(real: string): Promise<Buffer> {
  if ((await fs.promises.stat(real)).size > IMAGE_BYTES) throw invalid(TOO_LARGE);
  return fs.promises.readFile(real);
}

/**
 * The one file under the Codex CLI's home that Poly reads: an image Codex generated, by the path its own item gives
 * (`savedPath`: app-server-protocol `v2/item.rs`, `ImageGenerationItem.saved_path`). Codex saves it as
 * `<CODEX_HOME>/generated_images/<session>/<call>.png` (codex-rs `ext/image-generation/src/artifact.rs`,
 * `image_generation_artifact_path`, under the root `app-server/src/extensions.rs` gives it, `config.codex_home`), and the
 * Codex app shows that file (its `savedPath` as the image's source). Read only where its real path lies inside that
 * folder's real path, a regular file, an image by its bytes, within `IMAGE_BYTES`; every other path stays refused (`imageAt`).
 */
export async function readGeneratedImage(saved: string): Promise<{ name: string; type: string; data: string }> {
  const refused = (): never => { throw invalid('Poly does not read that file: it is private or a key.'); };
  if (typeof saved !== 'string' || !path.isAbsolute(saved)) refused();
  let folder: string, real: string;
  try {
    folder = await fs.promises.realpath(path.join(codexHome(), 'generated_images'));
    real = await fs.promises.realpath(saved);
  } catch { throw invalid('The generated image file is missing.'); }
  const inside = path.relative(folder, real);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || refusedPaths([`/${inside}`]).length) refused();
  if (!(await fs.promises.stat(real)).isFile()) refused();
  const bytes = await imageBytes(real);
  const extension = imageExtension(bytes);
  if (!extension) throw invalid('The generated image is not a PNG, JPEG, GIF or WebP image.');
  return { name: path.basename(real), type: IMAGE_TYPES[extension], data: bytes.toString('base64') };
}

/**
 * An image the user chose with + or dropped, by its absolute path on this Mac, read as `saveImage` reads one, with
 * its refusals (protected paths, not a PNG, JPEG, GIF or WebP, over `IMAGE_BYTES`), as the bytes a pasted image is sent with, so that
 * `server/routes.ts` sends it to the machine of a chat there.
 */
export async function readImageFile(file: string): Promise<{ name: string; type: string; data: string }> {
  const { real, extension } = await imageAt(file);
  return { name: path.basename(file), type: IMAGE_TYPES[extension], data: (await imageBytes(real)).toString('base64') };
}
