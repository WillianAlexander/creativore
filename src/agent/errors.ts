export type AgentErrorCode = 'CONFIG_INVALID' | 'CONFIG_NOT_FOUND' | 'JOB_INVALID' | 'BLENDER_NOT_FOUND' | 'BLENDER_VERSION' | 'PROBE_FAILED' | 'USAGE' | 'JOB_ID_CONFLICT' | 'JOB_NOT_FOUND' | 'JOB_TERMINAL' | 'ILLEGAL_TRANSITION' | 'REVISION_CONFLICT' | 'COORDINATOR_LOCKED' | 'JOB_LOCKED' | 'LOCK_NOT_BREAKABLE' | 'INTEGRITY_FAILED' | 'PATH_UNSAFE' | 'MANIFEST_INVALID';

export class AgentError extends Error {
  constructor(readonly code: AgentErrorCode, message: string, readonly hint?: string) {
    super(message);
    this.name = 'AgentError';
  }
}
