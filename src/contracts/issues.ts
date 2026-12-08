// Validation issues: one shape for schema errors and cross-reference errors, so agents get a single list to fix.

export type Severity = 'error' | 'warning';

export interface Issue {
  severity: Severity;
  /** Stable machine code, e.g. SCHEMA, CONTRACT_UNSUPPORTED, ANCHOR_UNKNOWN_LINE, ASSET_HASH_MISMATCH. */
  code: string;
  message: string;
  /** File the issue is about, relative to the project folder (or absolute for templates outside it). */
  file: string;
  /** JSON Pointer inside that file ("" = whole document). */
  pointer: string;
}

export class IssueList {
  readonly items: Issue[] = [];

  error(code: string, file: string, pointer: string, message: string): void {
    this.items.push({ severity: 'error', code, file, pointer, message });
  }

  warn(code: string, file: string, pointer: string, message: string): void {
    this.items.push({ severity: 'warning', code, file, pointer, message });
  }

  add(issues: Iterable<Issue>): void {
    for (const i of issues) this.items.push(i);
  }

  get errors(): Issue[] {
    return this.items.filter(i => i.severity === 'error');
  }

  get warnings(): Issue[] {
    return this.items.filter(i => i.severity === 'warning');
  }
}

/** Escapes one JSON Pointer token (RFC 6901). */
export function ptr(...tokens: Array<string | number>): string {
  return tokens.map(t => '/' + String(t).replace(/~/g, '~0').replace(/\//g, '~1')).join('');
}
