import fs from 'node:fs';
import path from 'node:path';
import { Coordinator } from '../../src/agent/jobs/coordinator.js';
import { validateJob } from '../../src/agent/jobs/validate.js';
import { loadAgentConfig } from '../../src/agent/config.js';

const [mode, home, input, extra, value] = process.argv.slice(2);
const repoRoot = path.resolve(import.meta.dirname, '../../..');
const config = loadAgentConfig({ repoRoot });
const manifest = mode === 'submit' || mode === 'hold-claim' ? fs.readFileSync(input!, 'utf8') : '';
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
let release: (() => void) | undefined;
const coordinator = new Coordinator({ repoRoot, home: path.resolve(home!), config, validate: async (doc, cfg, root, file) => {
  console.log('validating');
  if (mode === 'hold-claim') await new Promise<void>(resolve => { release = resolve; });
  if (mode === 'submit' && extra === '--slow-validation-ms') await delay(Number(value));
  return validateJob(doc, cfg, root, file);
} });

if (mode === 'submit' || mode === 'hold-claim') {
  const result = await coordinator.submit(manifest, { source: 'local-cli', requestId: null });
  console.log(JSON.stringify(result));
} else if (mode === 'cancel') {
  const result = await coordinator.cancel(input!);
  console.log(JSON.stringify(result));
} else {
  throw new Error(`unknown harness mode: ${mode}`);
}
void release;
