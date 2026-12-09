export type GpuSource = 'cim' | 'nvidia-smi' | 'drm' | 'lspci';
export interface GpuFact {
  vendor: string;
  vendorId: string | null;
  deviceId: string | null;
  name: string | null;
  vramMb: number | null;
  driver: string | null;
  source: GpuSource;
}
export interface DrmCardEntry { card: string; vendor?: string; device?: string; uevent?: string; }
const id = (s: string | null | undefined): string | null => {
  if (!s) return null;
  const m = /(?:VEN_|\[)?([0-9a-f]{4})(?:\])?/i.exec(s);
  return m ? `0x${m[1]!.toLowerCase()}` : null;
};
export function vendorName(vendorId: string | null): string {
  switch (vendorId?.toLowerCase()) {
    case '0x10de': return 'NVIDIA'; case '0x1002': return 'AMD'; case '0x8086': return 'Intel'; case '0x1414': return 'Microsoft'; default: return 'unknown';
  }
}
function asObject(input: unknown): Record<string, unknown> | null { return typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function numeric(value: unknown): number | null { const n = typeof value === 'number' ? value : Number(value); return Number.isFinite(n) && n >= 0 ? n : null; }
function makeGpu(source: GpuSource, vendorId: string | null, deviceId: string | null, name: string | null, vramMb: number | null, driver: string | null): GpuFact {
  return { vendor: vendorName(vendorId), vendorId, deviceId, name, vramMb, driver, source };
}
export function parseCimVideoControllers(json: string): GpuFact[] {
  try {
    const parsed: unknown = JSON.parse(json); const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.flatMap(value => {
      const row = asObject(value); if (!row) return [];
      const pnp = String(row.PNPDeviceID ?? '');
      const vendorId = /VEN_([0-9a-f]{4})/i.exec(pnp)?.[1] ? `0x${/VEN_([0-9a-f]{4})/i.exec(pnp)![1]!.toLowerCase()}` : null;
      const deviceId = /DEV_([0-9a-f]{4})/i.exec(pnp)?.[1] ? `0x${/DEV_([0-9a-f]{4})/i.exec(pnp)![1]!.toLowerCase()}` : null;
      const ram = row.AdapterRAM === null ? null : numeric(row.AdapterRAM);
      const name = typeof row.Name === 'string' ? row.Name : null;
      if (!name && !vendorId && !deviceId) return [];
      return [makeGpu('cim', vendorId, deviceId, name, ram === null ? null : ram / 1048576, typeof row.DriverVersion === 'string' ? row.DriverVersion : null)];
    });
  } catch { return []; }
}
function csvRow(line: string): string[] {
  const fields: string[] = []; let field = ''; let quoted = false;
  for (let i = 0; i < line.length; i++) { const c = line[i]!; if (c === '"' && line[i + 1] === '"' && quoted) { field += '"'; i++; } else if (c === '"') quoted = !quoted; else if (c === ',' && !quoted) { fields.push(field.trim()); field = ''; } else field += c; }
  fields.push(field.trim()); return fields;
}
export function parseNvidiaSmi(csv: string): GpuFact[] {
  if (!csv.trim()) return [];
  return csv.split(/\r?\n/).flatMap(line => {
    if (!line.trim()) return [];
    const cols = csvRow(line); if (cols.length < 4) return [];
    const pci = /(?:0x)?([0-9a-f]{4})(?:0x)?([0-9a-f]{4})/i.exec(cols[3]!);
    const deviceId = pci ? `0x${pci[1]!.toLowerCase()}` : null;
    const memory = numeric(cols[1]);
    return [makeGpu('nvidia-smi', '0x10de', deviceId, cols[0] || null, memory, cols[2] || null)];
  });
}
export function parseDrmCards(entries: DrmCardEntry[]): GpuFact[] {
  return entries.flatMap(entry => {
    const vendorId = id(entry.vendor); const deviceId = id(entry.device);
    if (!vendorId || !deviceId) return [];
    const driver = /^DRIVER=(.+)$/mi.exec(entry.uevent ?? '')?.[1]?.trim() || null;
    return [makeGpu('drm', vendorId, deviceId, entry.card, null, driver)];
  });
}
export function parseLspci(text: string): GpuFact[] {
  return text.split(/\r?\n/).flatMap(line => {
    if (!/"(?:VGA compatible controller|3D controller|Display controller)(?:\s|\[)/i.test(line)) return [];
    const fields = [...line.matchAll(/"([^"]*)"/g)].map(m => m[1]!);
    if (fields.length < 3) return [];
    const vendorId = id(fields[1]); const deviceId = id(fields[2]);
    const name = fields[2]!.replace(/\s*\[[0-9a-f]{4}\]\s*$/i, '') || null;
    return [makeGpu('lspci', vendorId, deviceId, name, null, null)];
  });
}
export function parseCgroupMemoryMax(text: string): number | null {
  const value = text.trim(); if (!value || value === 'max' || !/^\d+$/.test(value)) return null;
  const bytes = Number(value); return Number.isSafeInteger(bytes) ? bytes / 1048576 : null;
}
export function parseCgroupCpuMax(text: string): number | null {
  const parts = text.trim().split(/\s+/); if (parts.length !== 2 || parts[0] === 'max') return null;
  const quota = Number(parts[0]); const period = Number(parts[1]);
  return Number.isFinite(quota) && Number.isFinite(period) && quota >= 0 && period > 0 ? quota / period : null;
}
