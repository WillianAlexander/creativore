// Human-readable rendering of a ValidationReport (the --json output is the report itself).
import type { Issue } from './issues.js';
import type { ValidationReport } from './validate.js';

export function formatIssues(issues: Issue[]): string {
  return issues.map(i => `${i.severity === 'error' ? 'ERROR' : 'WARN '} ${i.code.padEnd(28)} ${i.file}${i.pointer ? '#' + i.pointer : ''}\n      ${i.message}`).join('\n');
}

export function formatValidation(r: ValidationReport): string {
  const lines = [
    `project ${r.project.id ?? '?'} (${r.project.contract ?? 'no contract'}) · scenes ${r.scenes.count} (${r.scenes.contract ?? 'no contract'})`,
    `templates: ${r.templatesUsed.length ? r.templatesUsed.map(t => `${t.id}@${t.version}`).join(', ') : '—'}`,
    '',
  ];
  for (const i of r.issues) {
    lines.push(`${i.severity === 'error' ? 'ERROR' : 'WARN '} ${i.code.padEnd(28)} ${i.file}${i.pointer ? '#' + i.pointer : ''}`);
    lines.push(`      ${i.message}`);
  }
  lines.push('', `${r.summary.errors} error(s) · ${r.summary.warnings} warning(s) → ${r.ok ? 'VALID' : 'INVALID'}`);
  return lines.join('\n');
}
