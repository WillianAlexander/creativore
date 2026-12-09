// Engine error type: machine-readable code + message + optional hint, serialisable to JSON.

export type EngineErrorCode =
  | 'CONFIG_INVALID'
  | 'CONFIG_NOT_FOUND'
  | 'PROCESS_SPAWN_FAILED'
  | 'PROCESS_TIMEOUT'
  | 'PROCESS_FAILED'
  | 'LEMO_NOT_FOUND'
  | 'DEPENDENCY_NOT_READY'
  | 'PRODUCTION_LOCKED'
  | 'PREPARE_STALE'
  | 'STAGE_FAILED'
  | 'QC_FAILED'
  | 'USAGE';

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly hint: string | undefined;

  constructor(code: EngineErrorCode, message: string, hint?: string) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.hint = hint;
  }

  toJSON(): { code: EngineErrorCode; message: string; hint?: string } {
    return this.hint ? { code: this.code, message: this.message, hint: this.hint } : { code: this.code, message: this.message };
  }
}
