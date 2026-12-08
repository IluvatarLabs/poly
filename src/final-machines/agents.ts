import { execFile } from 'node:child_process';
import type { AgentInfo, HostAgent } from '../contract.ts';

export function hostAgents(agents: AgentInfo[]): Promise<HostAgent[]> {
  return Promise.all(agents.map(agent => {
    if (!agent.command || !agent.installed) return { ...agent, version: null, versionError: 'Not installed' };
    // The native CLIs document --version. Arbitrary custom commands do not.
    if (agent.kind !== 'native') return { ...agent, version: null, versionError: 'Version is not available from this agent’s listing' };
    return new Promise<HostAgent>(resolve => {
      execFile(agent.command!, ['--version'], { timeout: 5000, maxBuffer: 65536 }, (error, stdout) => {
        const version = stdout.trim();
        resolve({ ...agent, version: error || !version ? null : version, versionError: error?.message ?? (!version ? 'No version reported' : null) });
      });
    });
  }));
}
