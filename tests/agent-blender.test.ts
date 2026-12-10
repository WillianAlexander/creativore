import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { locateBlender, blenderEnv } from '../src/agent/blender/locate.js';
import { diagnoseBlender } from '../src/agent/blender/diagnose.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { detectHardware, type HardwareFacts } from '../src/agent/hardware/detect.js';
import { buildCapabilities } from '../src/agent/capabilities.js';
import { validateDocument } from '../src/contracts/registry.js';

const root = path.resolve(import.meta.dirname, '../..');
const cfg = loadAgentConfig({ repoRoot: root });
const fixtureDir = path.join(root, 'tests', 'fixtures', 'agent', 'probe');
const listOutput = `REEL_PROBE ${fs.readFileSync(path.join(fixtureDir, 'list.json'), 'utf8').trim()}`;
const output = (text = '', stderr = '', ok = true, timedOut = false, aborted = false) => ({
  stdout: text,
  stderr,
  ok,
  timedOut,
  aborted,
  exitCode: ok ? 0 : 3,
  spawnError: null,
  durationMs: 10,
});

function createRunner(options: {
  version?: string;
  failBackend?: string;
  timeoutBackend?: string;
  abortBackend?: string;
  eeveeFailure?: boolean;
  onCall?: (args: readonly string[], timeoutMs?: number) => void;
} = {}) {
  const invocations: Array<{ args: readonly string[]; timeoutMs?: number }> = [];
  const controller = new AbortController();
  const runProcess = async (_exe: string, args: readonly string[], opts: { timeoutMs?: number }) => {
    invocations.push({ args, timeoutMs: opts.timeoutMs });
    options.onCall?.(args, opts.timeoutMs);
    if (args[0] === '--version') {
      return output(`Blender ${options.version ?? '4.5.17'}\nbuild hash: abc123`);
    }
    if (args.includes('--list')) return output(listOutput);
    if (args.includes('--verify-cycles')) {
      const backend = args[args.indexOf('--verify-cycles') + 1]!;
      if (backend === options.abortBackend) {
        controller.abort();
        return output('', '', false, false, true);
      }
      if (backend === options.timeoutBackend) return output('', '', false, true);
      if (backend === options.failBackend) return output('', 'probe failed'.repeat(50), false);
      fs.writeFileSync(path.join(args[args.indexOf('--out') + 1]!, `probe_${backend}.png`), 'png');
      return output(`REEL_PROBE {"backend":"${backend}","ok":true,"ms":5}`);
    }
    if (options.eeveeFailure) return output('', 'eevee failed', false);
    fs.writeFileSync(path.join(args[args.indexOf('--out') + 1]!, 'probe_eevee.png'), 'png');
    return output('REEL_PROBE {"eevee":true,"ok":true,"ms":8,"glRenderer":"llvmpipe"}');
  };
  return { runProcess, invocations, signal: controller.signal, controller };
}

async function withWorkDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-blender-'));
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Blender location honors environment, config, then platform default', () => {
  const env = { REEL_AGENT_BLENDER: 'env-blender' } as NodeJS.ProcessEnv;
  assert.deepEqual(locateBlender(cfg, { repoRoot: root, env, platform: 'linux' }), {
    path: 'env-blender', source: 'env',
  });
  const configured = { ...cfg, blender: { ...cfg.blender, path: 'configured' } };
  assert.deepEqual(locateBlender(configured, { repoRoot: root, env: {}, platform: 'linux' }), {
    path: path.join(root, 'configured'), source: 'config',
  });
  assert.equal(locateBlender(cfg, { repoRoot: root, env: {}, platform: 'linux' })?.source, 'default');
  assert.equal(locateBlender(cfg, { repoRoot: root, env: {}, platform: 'freebsd' }), null);
});

test('macOS Blender location honors env and config, then the /Applications default', () => {
  const env = { REEL_AGENT_BLENDER: 'env-blender' } as NodeJS.ProcessEnv;
  assert.deepEqual(locateBlender(cfg, { repoRoot: root, env, platform: 'darwin' }), {
    path: 'env-blender', source: 'env',
  });
  const configured = { ...cfg, blender: { ...cfg.blender, path: '/opt/custom/blender' } };
  assert.deepEqual(locateBlender(configured, { repoRoot: root, env: {}, platform: 'darwin' }), {
    path: '/opt/custom/blender', source: 'config',
  });
  const macDefault = '/Applications/Blender.app/Contents/MacOS/Blender';
  const located = locateBlender(cfg, { repoRoot: root, env: {}, platform: 'darwin' });
  if (fs.existsSync(macDefault)) assert.deepEqual(located, { path: macDefault, source: 'default' });
  else assert.equal(located, null);
});

test('Linux Blender environment prepends packaged libraries', () => {
  const env = blenderEnv(root, 'linux');
  assert.ok(env.LD_LIBRARY_PATH?.startsWith(path.join(root, '.tools/linux/libs/usr/lib/x86_64-linux-gnu')));
});

test('diagnostics classify recorded probe results independently', async () => {
  const fake = createRunner();
  await withWorkDir(async workDir => {
    const result = await diagnoseBlender(cfg, {
      repoRoot: root,
      env: { REEL_AGENT_BLENDER: 'blender' },
      platform: 'linux',
      verify: true,
      workDir,
      runProcess: fake.runProcess as any,
    });
    assert.equal(result.blender.version, '4.5.17');
    assert.equal(result.blender.status, 'ok');
    assert.equal(result.backends.cycles.CPU?.status, 'verified');
    assert.equal(result.backends.cycles.CUDA?.status, 'verified');
    assert.equal(result.backends.cycles.ONEAPI?.status, 'unlisted');
    assert.equal(result.backends.eevee.status, 'verified');
    assert.ok(fake.invocations.some(call => call.args.includes('CUDA') && call.timeoutMs === cfg.verify.backendTimeoutSec * 1000));
    assert.deepEqual(fs.readdirSync(workDir), []);
  });
});

test('version mismatch prevents every probe process', async () => {
  for (const version of ['4.4.3', '5.3.1']) {
    const fake = createRunner({ version });
    await withWorkDir(async workDir => {
      const result = await diagnoseBlender(cfg, {
        repoRoot: root,
        env: { REEL_AGENT_BLENDER: 'blender' },
        verify: true,
        workDir,
        runProcess: fake.runProcess as any,
      });
      assert.equal(result.blender.status, 'version-mismatch');
      assert.equal(fake.invocations.length, 1);
      assert.deepEqual(fake.invocations[0]?.args, ['--version']);
    });
  }
});

test('missing Blender is unusable with all backend results skipped', async () => {
  const result = await diagnoseBlender(cfg, {
    repoRoot: root,
    env: {},
    platform: 'freebsd',
    verify: true,
    workDir: os.tmpdir(),
    runProcess: createRunner().runProcess as any,
  });
  assert.equal(result.blender.status, 'missing');
  assert.ok(Object.values(result.backends.cycles).every(item => item.status === 'skipped'));
  assert.equal(result.backends.eevee.status, 'skipped');
  assert.equal(buildCapabilities(emptyHardware(), result.blender, result.backends.cycles, result.backends.eevee).verdict.usable, false);
});

test('failed CPU probe records a bounded error and removes scratch output', async () => {
  const fake = createRunner({ failBackend: 'CPU' });
  await withWorkDir(async workDir => {
    const result = await diagnoseBlender(cfg, {
      repoRoot: root, env: { REEL_AGENT_BLENDER: 'blender' }, verify: true, workDir,
      runProcess: fake.runProcess as any,
    });
    assert.equal(result.backends.cycles.CPU?.status, 'failed');
    assert.ok((result.backends.cycles.CPU?.error?.length ?? 0) <= 300);
    assert.deepEqual(fs.readdirSync(workDir), []);
  });
});

test('CPU timeout does not prevent next backend or Eevee from using independent timeouts', async () => {
  const fake = createRunner({ timeoutBackend: 'CPU' });
  await withWorkDir(async workDir => {
    const result = await diagnoseBlender(cfg, {
      repoRoot: root, env: { REEL_AGENT_BLENDER: 'blender' }, verify: true, workDir,
      runProcess: fake.runProcess as any,
    });
    assert.equal(result.backends.cycles.CPU?.status, 'failed');
    assert.match(result.backends.cycles.CPU?.error ?? '', /timeout/i);
    const probes = fake.invocations.filter(call => call.args.includes('--verify-cycles'));
    assert.deepEqual(probes.map(call => call.args[call.args.indexOf('--verify-cycles') + 1]), ['CPU', 'CUDA']);
    assert.ok(probes.every(call => call.timeoutMs === cfg.verify.backendTimeoutSec * 1000));
    assert.equal(fake.invocations.find(call => call.args.includes('--list'))?.timeoutMs, cfg.verify.listTimeoutSec * 1000);
    assert.equal(fake.invocations.find(call => call.args.includes('--verify-eevee'))?.timeoutMs, cfg.verify.eeveeTimeoutSec * 1000);
    assert.deepEqual(fs.readdirSync(workDir), []);
  });
});

test('Eevee failure does not change verified CPU usability', async () => {
  const fake = createRunner({ eeveeFailure: true });
  await withWorkDir(async workDir => {
    const result = await diagnoseBlender(cfg, {
      repoRoot: root, env: { REEL_AGENT_BLENDER: 'blender' }, verify: true, workDir,
      runProcess: fake.runProcess as any,
    });
    assert.equal(result.backends.eevee.status, 'failed');
    assert.equal(buildCapabilities(emptyHardware(), result.blender, result.backends.cycles, result.backends.eevee).verdict.usable, true);
  });
});

test('verify=false only checks version and skips all probes', async () => {
  const fake = createRunner();
  const result = await diagnoseBlender(cfg, {
    repoRoot: root, env: { REEL_AGENT_BLENDER: 'blender' }, verify: false,
    workDir: os.tmpdir(), runProcess: fake.runProcess as any,
  });
  assert.deepEqual(fake.invocations.map(call => call.args), [['--version']]);
  assert.ok(Object.values(result.backends.cycles).every(item => item.status === 'skipped'));
  assert.equal(result.backends.eevee.status, 'skipped');
});

test('abort during backend probe reports cancellation and stops further probes', async () => {
  const fake = createRunner({ abortBackend: 'CPU' });
  await withWorkDir(async workDir => {
    const result = await diagnoseBlender(cfg, {
      repoRoot: root, env: { REEL_AGENT_BLENDER: 'blender' }, verify: true, workDir,
      runProcess: fake.runProcess as any, signal: fake.signal,
    });
    assert.equal(result.backends.cycles.CPU?.status, 'failed');
    assert.match(result.backends.cycles.CPU?.error ?? '', /cancelled/i);
    assert.equal(fake.invocations.some(call => call.args.includes('--verify-cycles') && call.args.includes('CUDA')), false);
    assert.equal(fake.invocations.some(call => call.args.includes('--verify-eevee')), false);
  });
});

test('real Blender probes CPU and exploratory Eevee when available', { skip: !locateBlender(cfg, { repoRoot: root, env: {}, platform: process.platform }) }, async () => {
  await withWorkDir(async workDir => {
    const hw = await detectHardware({ homeForDisk: workDir });
    const result = await diagnoseBlender(cfg, {
      repoRoot: root, env: {}, platform: process.platform, verify: true, workDir,
    });
    assert.equal(result.blender.version, '4.5.17');
    assert.equal(result.backends.cycles.CPU?.status, 'verified', JSON.stringify(result));
    const doc = buildCapabilities(hw, result.blender, result.backends.cycles, result.backends.eevee);
    assert.equal(validateDocument(doc, 'agentcapabilities', 'real').ok, true);
    console.log('REAL_BLENDER ' + JSON.stringify({
      platform: process.platform,
      version: result.blender.version,
      backends: Object.fromEntries(Object.entries(result.backends.cycles).map(([key, value]) => [key, {
        status: value.status, devices: value.devices,
      }])),
      cpuMs: result.backends.cycles.CPU?.ms,
      eevee: { status: result.backends.eevee.status, glRenderer: result.backends.eevee.glRenderer },
    }));
  });
});

function emptyHardware(): HardwareFacts {
  return {
    host: { status: 'unknown', platform: null, arch: null, release: null, wsl: null, container: 'unknown' },
    cpu: { status: 'unknown', model: null, logical: null, cgroupCpus: null },
    memory: { status: 'unknown', totalMb: null, freeMb: null, cgroupLimitMb: null },
    disk: { status: 'unknown', path: null, freeMb: null, totalMb: null },
    gpus: { status: 'unknown', items: [], sources: {} },
  };
}
