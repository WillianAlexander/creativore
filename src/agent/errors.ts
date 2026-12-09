export type AgentErrorCode = 'CONFIG_INVALID' | 'CONFIG_NOT_FOUND' | 'JOB_INVALID' | 'BLENDER_NOT_FOUND' | 'BLENDER_VERSION' | 'PROBE_FAILED' | 'USAGE';

export class AgentError extends Error {
  constructor(readonly code: AgentErrorCode, message: string, readonly hint?: string) {
    super(message);
    this.name = 'AgentError';
  }
}
