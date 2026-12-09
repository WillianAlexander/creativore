import fs from 'node:fs';
import { AgentError } from '../../src/agent/errors.js';
import { appendLine, writeFileAtomic } from '../../src/agent/store/atomic.js';
import { acquireLock } from '../../src/agent/store/lock.js';

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(file: string): Promise<boolean> {
  console.log('waiting');
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    await sleep(10);
  }
  process.exitCode = 4;
  return false;
}

async function tryLock(file: string, kind: 'coordinator' | 'job', waitMs: number, holdMs: number): Promise<void> {
  if (!await waitFor(`${file}.go`)) return;
  let lock: Awaited<ReturnType<typeof acquireLock>>;
  try {
    lock = await acquireLock(file, kind, { waitMs, command: 'test contender' });
  } catch (error) {
    const code = (error as AgentError).code;
    if (code === 'COORDINATOR_LOCKED' || code === 'JOB_LOCKED') {
      console.log('lost');
      process.exitCode = 3;
      return;
    }
    console.error(error);
    process.exitCode = 1;
    return;
  }
  const instanceId = JSON.parse(fs.readFileSync(file, 'utf8')).instanceId as string;
  appendLine(`${file}.log`, `start ${instanceId}`);
  console.log(`won ${instanceId}`);
  try { await sleep(holdMs); }
  finally {
    appendLine(`${file}.log`, `end ${instanceId}`);
    await lock.release();
  }
}

async function writeMany(target: string, writer: string): Promise<void> {
  if (!await waitFor(`${target}.go`)) return;
  const padding = 'x'.repeat(64 * 1024);
  for (let i = 0; i < 30; i += 1) writeFileAtomic(target, JSON.stringify({ writer, i, padding }));
}

async function legacyHolder(file: string, kind: 'coordinator' | 'job', lifetime: number): Promise<void> {
  const lock = await acquireLock(file, kind, { waitMs: 1000, command: 'test lock holder' });
  console.log('ready');
  const timer = setTimeout(async () => { await lock.release(); }, lifetime);
  process.on('SIGTERM', async () => { clearTimeout(timer); await lock.release(); });
}

const [mode, arg1, arg2, arg3, arg4] = process.argv.slice(2);

try {
  if (mode === 'try') {
    await tryLock(arg1!, arg2 as 'coordinator' | 'job', Number(arg3), Number(arg4));
  } else if (mode === 'write') {
    await writeMany(arg1!, arg2!);
  } else {
    await legacyHolder(mode!, arg1 as 'coordinator' | 'job', Number(arg2 ?? 30000));
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
