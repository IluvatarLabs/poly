// SSH remote connection lifecycle, connection CRUD, color updates, and remote turn counting.
import { randomUUID } from 'node:crypto';
import { PolyError, type Connection, type ConnectionStatus, type Engine, type EngineEvent, type Remotes } from '../contract.ts';
import { connectionOptions } from '../final-machines/connections.ts';
import { openRemotes } from '../remote.ts';
import { invalid } from './engine-types.ts';
import type { SettingsService } from './settings-service.ts';

export interface RemoteHost {
  root: string;
  remote: string | null;
  settings: SettingsService;
  emit: (event: EngineEvent) => void;
  onAwake: () => void;
  onIndex: () => void;
}

export class RemoteService {
  readonly remotes: Remotes;
  private readonly host: RemoteHost;

  constructor(host: RemoteHost) {
    this.host = host;
    this.remotes = openRemotes({ dataDir: host.root, remote: host.remote });
    this.remotes.on(event => {
      host.emit(event);
      if (event.type === 'summary' || event.type === 'connection') host.onAwake();
    });
  }

  /**
   * Lists the saved connections and connects those switched on. Not in the constructor: listing one tells of it at once
   * (`connection`), and its host answers that through `remotes` (`onAwake`), which it holds only once this is made.
   */
  start(): void {
    this.connect();
  }

  private connection(id: string): Connection {
    const found = this.host.settings.current.connections.find(item => item.id === id);
    if (!found) throw new PolyError('not-found', 'There is no such connection.');
    return found;
  }

  private status(id: string): ConnectionStatus {
    const found = this.remotes.list().find(item => item.id === id);
    if (!found) throw new Error(`Poly's connections do not list ${id}.`);
    return found;
  }

  private connect(options?: { stop?: ReadonlySet<string> }): void {
    this.remotes.update(this.host.settings.current.connections.map(item => ({ ...item })), options);
  }

  private async turnsOn(id: string): Promise<number> {
    let reply;
    try {
      reply = await this.remotes.request(id, { method: 'GET', path: '/api/running' });
    } catch (error) {
      if (error instanceof PolyError && error.code === 'unavailable') return 0;
      throw error;
    }
    const answer = JSON.parse(String(reply.body)) as { chats?: unknown; error?: unknown };
    if (reply.status !== 200) throw Object.assign(new Error(typeof answer.error === 'string' ? answer.error : `The machine answered ${reply.status}.`), { status: reply.status });
    return typeof answer.chats === 'number' ? answer.chats : 0;
  }

  addConnection(input: Parameters<Engine['addConnection']>[0]): ConnectionStatus {
    if (!input || typeof input !== 'object') throw invalid('Send an object.');
    if (input.on !== undefined && typeof input.on !== 'boolean') throw invalid('A connection is on or off.');
    const host = typeof input.host === 'string' ? input.host.trim() : '';
    if (!host) throw invalid('Hostname is required');
    if (host.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(host) || host.length > 1000) throw invalid('That is not a host.');
    const connections = this.host.settings.current.connections;
    if (connections.some(item => item.host === host)) throw invalid(`${host} is already a connection.`);
    if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 200)) throw invalid('A connection\'s name is at most 200 characters.');
    if (input.id !== undefined && (typeof input.id !== 'string' || !/^[\w-]{1,100}$/.test(input.id) || connections.some(item => item.id === input.id))) {
      throw invalid('That is not a connection\'s id.');
    }
    const connection: Connection = { id: input.id ?? randomUUID(), host, name: input.name?.trim() || host, on: input.on ?? true, ...connectionOptions(input) };
    this.host.settings.keepConnections([...connections, connection]);
    this.connect();
    this.host.onIndex();
    return this.status(connection.id);
  }

  async updateConnection(
    id: string,
    patch: { name?: string; on?: boolean; stop?: boolean; host?: string; port?: number | null; identityFile?: string | null },
  ): Promise<ConnectionStatus> {
    const before = this.connection(id);
    if (!patch || typeof patch !== 'object') throw invalid('Send an object.');
    const host = patch.host === undefined ? undefined : typeof patch.host === 'string' ? patch.host.trim() : '';
    if (host !== undefined) {
      if (!host || host.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(host) || host.length > 1000) throw invalid('That is not a host.');
      if (this.host.settings.current.connections.some(item => item.id !== id && item.host === host)) throw invalid(`${host} is already a connection.`);
    }
    const options = patch.port !== undefined || patch.identityFile !== undefined
      ? connectionOptions({ port: patch.port === undefined ? before.port : patch.port, identityFile: patch.identityFile === undefined ? before.identityFile : patch.identityFile })
      : null;
    if (patch.name !== undefined && (typeof patch.name !== 'string' || patch.name.length > 200)) throw invalid('A connection\'s name is at most 200 characters.');
    if (patch.on !== undefined && typeof patch.on !== 'boolean') throw invalid('A connection is on or off.');
    const next = (current: Connection): Connection => {
      const { port: _port, identityFile: _identity, ...rest } = current;
      return {
        ...(options ? { ...rest, ...options } : current), ...(host !== undefined ? { host } : {}),
        ...(patch.name !== undefined ? { name: patch.name.trim() || host || current.host } : {}), ...(patch.on !== undefined ? { on: patch.on } : {}),
      };
    };
    const stop = patch.on === false && before.on && patch.stop === true ? new Set([id]) : undefined;
    await this.host.settings.saveConnections(connections => connections.map(item => (item.id === id ? next(item) : item)));
    this.connect(stop ? { stop } : undefined);
    return this.status(id);
  }

  async removeConnection(id: string, options: { stop?: boolean } = {}): Promise<void> {
    const before = this.connection(id);
    if (options?.stop !== true && await this.turnsOn(id) > 0) throw new PolyError('running', `Stop the turn on ${before.name} before removing it.`);
    this.connection(id);
    const stop = options?.stop === true ? new Set([id]) : undefined;
    await this.host.settings.saveConnections(connections => connections.filter(item => item.id !== id));
    this.connect(stop ? { stop } : undefined);
    this.host.onIndex();
  }

  setConnectionColor(id: string, color: string | null): ConnectionStatus {
    const before = this.connection(id);
    if (color !== null && (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))) throw invalid('Use a six-digit hex color or null');
    this.host.settings.keepConnections(this.host.settings.current.connections.map(item => (item.id === id ? { ...before, color } : item)));
    this.connect();
    return this.status(id);
  }

  close(): Promise<void> {
    return this.remotes.close().catch(error => {
      console.error('Poly could not end its other machines:', (error as Error).message);
    });
  }
}
