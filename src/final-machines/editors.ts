import { PolyError, type Connection } from '../contract.ts';

// Codex desktop early-bootstrap-916, evl/evc: a remote authority and encoded path,
// delivered as folder-uri/file-uri to the editor. The system open remains the child.
export function remoteEditorAddress(connection: Connection, folder: string, vscode: boolean): string {
  // Orca resolveVsCodeSshAuthority requires a config alias for custom ports.
  // An editor cannot inherit Poly's explicit SSH options from an address.
  if (connection.port || connection.identityFile || (vscode && /^ssh:\/\//.test(connection.host))) {
    throw new PolyError('unavailable', 'Use an SSH configuration alias with its port and identity settings to open this host in an editor.');
  }
  const host = connection.host.replace(/^ssh:\/\//, '').replace(/\/+$/, '');
  const suffix = folder.split('/').map(encodeURIComponent).join('/');
  return vscode ? `vscode-remote://ssh-remote+${host}${suffix}` : `zed://ssh/${host}${suffix}`;
}

export const isVSCode = (app: string | null): boolean => !!app && /(?:^|\/)Visual Studio Code(?: - Insiders)?(?:\.app)?$/i.test(app);
