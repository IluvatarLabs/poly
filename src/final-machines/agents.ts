import { execFile } from 'node:child_process';
import type { AgentInfo, HostAgent } from '../contract.ts';

export function hostAgents(agents: AgentInfo[]): Promise<HostAgent[]> {
  return Promise.all(agents.map(agent => {
    if (!agent.command || !agent.installed) return { ...agent, version: null, versionError: 'Not installed' };
    // The native CLIs document --version. An ACP agent says its own in its `initialize` (`agentInfo.version`), as its last
    // one on this machine did (`AgentInfo.version`); arbitrary commands document no flag.
    if (agent.kind !== 'native') {
      return { ...agent, version: agent.version ?? null, versionError: agent.version ? null : 'Its version shows once Poly has started it on this machine' };
    }
    return new Promise<HostAgent>(resolve => {
      execFile(agent.command!, ['--version'], { timeout: 5000, maxBuffer: 65536 }, (error, stdout) => {
        const version = stdout.trim();
        resolve({ ...agent, version: error || !version ? null : version, versionError: error?.message ?? (!version ? 'No version reported' : null) });
      });
    });
  }));
}
