import fs from 'node:fs';
import path from 'node:path';
import { Executor } from '../../src/agent/exec/executor.js';
import { loadAgentConfig } from '../../src/agent/config.js';
import { readLease } from '../../src/agent/exec/lease.js';

const args = process.argv.slice(2);
const repoRoot = args[0];
const home = args[1];
const jobId = args[2];
const fakeScript = args[3];
if (!repoRoot || !home || !jobId) throw new Error('usage: agent-executor-harness <repoRoot> <home> <jobId> [fakeScript|- for real Blender]');
const root = repoRoot; const jobHome = home; const id = jobId; const fake = fakeScript;
const config = loadAgentConfig({ repoRoot: root });
const executor = new Executor({
  repoRoot: root,
  home: jobHome,
  config,
  ...(fakeScript && fakeScript !== '-' ? { blender: { command: process.execPath, argsPrefix: [fake!] }, faults: { currentFingerprint: 'a'.repeat(64) } } : {}),
});

async function waitForChild(): Promise<void> {
  const deadline = Date.now() + 30000;
  const dir = path.join(jobHome, 'jobs', id);
  while (Date.now() < deadline) {
    const lease = readLease(dir);
    if (lease && lease !== 'invalid' && lease.child) {
      process.stdout.write(`running ${process.pid} ${lease.child.pid}\n`);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('executor child was not recorded within 30000ms');
}

void (async () => {
  const run = executor.runOnce({ jobId: id });
  await waitForChild();
  const result = await run;
  process.stdout.write(`finished ${JSON.stringify(result)}\n`);
})().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
