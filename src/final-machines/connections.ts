import { PolyError, type Connection } from '../contract.ts';

export type ConnectionOptions = Pick<Connection, 'port' | 'identityFile'>;

export function connectionOptions(input: ConnectionOptions): ConnectionOptions {
  const { port, identityFile } = input;
  if (port !== undefined && port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new PolyError('invalid', 'SSH port must be an integer between 1 and 65535.');
  }
  if (identityFile !== undefined && identityFile !== null && (typeof identityFile !== 'string' || /[\r\n\0]/.test(identityFile) || identityFile.length > 4096)) {
    throw new PolyError('invalid', 'Give the identity file path, or leave it blank.');
  }
  return { ...(port != null ? { port } : {}), ...(identityFile?.trim() ? { identityFile: identityFile.trim() } : {}) };
}

// -o works for ssh and scp (whose -p/-P flags differ). Only OpenSSH reads the key.
export function connectionArgs(input: ConnectionOptions): string[] {
  const { port, identityFile } = connectionOptions(input);
  return [...(port ? ['-o', `Port=${port}`] : []), ...(identityFile ? ['-i', identityFile] : [])];
}
