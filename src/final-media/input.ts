import path from 'node:path';
// An audio clip a message carried before clips were removed (#16), named by its path in a switch's note (`brief.ts`).
export const audioNote = (files: string[] | undefined, folder: string): string =>
  files?.length ? `Audio: ${files.map(file => path.join(folder, file)).join(', ')}` : '';
