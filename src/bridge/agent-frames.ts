import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { JobStore } from '../agent/jobs/store.js';
import { loadAgentConfig } from '../agent/config.js';
import { resolveHome } from '../agent/paths.js';
import { inspectPublication } from '../agent/exec/publish.js';
import { validateProject } from '../contracts/validate.js';

export type BridgeErrorCode = 'JOB_NOT_PUBLISHED' | 'JOB_IDENTITY' | 'FRAMES_INCOMPLETE' | 'FRAMES_DUPLICATE' | 'SHA_MISMATCH' | 'PROJECT_EXISTS' | 'PROJECT_INVALID' | 'USAGE';
export class BridgeError extends Error {
  constructor(readonly code: BridgeErrorCode, message: string) { super(message); this.name = 'BridgeError'; }
}

export interface ImportAgentFramesOptions {
  agentHome?: string;
  jobId: string;
  parentDir: string;
  projectId: string;
  title: string;
  narration: string;
  voice: { provider: 'kokoro'; voice: string; lang: string };
  fit: 'fps' | 'stretch' | 'loop';
  fps: number;
  expect?: { frames?: number; width?: number; height?: number; fps?: number };
  timing?: unknown;
  fault?: (copiedFrame: number) => void;
}

interface PublishedFrame { n: number; file: string; sha256: string; bytes: number }
interface Artifacts { jobId: string; executionId: string; frames: PublishedFrame[]; identity: { template?: { sha256?: string }; blender?: { version?: string } } }

function sha256(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function rootDir(): string {
  let dir = import.meta.dirname;
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'agent.config.json')) && fs.existsSync(path.join(dir, 'schemas'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error('reel-engine repository root not found');
}
function bad(code: BridgeErrorCode, message: string): never { throw new BridgeError(code, message); }

async function copyVerified(source: string, target: string, expectedSha: string, expectedBytes: number): Promise<void> {
  const hash = createHash('sha256');
  let bytes = 0;
  const verify = new Transform({ transform(chunk: Buffer, _encoding, callback) { hash.update(chunk); bytes += chunk.length; callback(null, chunk); } });
  await pipeline(fs.createReadStream(source), verify, fs.createWriteStream(target, { flags: 'wx' }));
  if (bytes !== expectedBytes || hash.digest('hex') !== expectedSha) bad('SHA_MISMATCH', `copied frame ${path.basename(source)} does not match artifacts.json`);
}

function cleanupRetry(dir: string): void {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM' || attempt === 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
    }
  }
}

export async function importAgentFrames(options: ImportAgentFramesOptions): Promise<{ projectDir: string; frames: number; warnings: string[] }> {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(options.projectId) || !options.jobId || !options.title || !options.narration || !['fps', 'stretch', 'loop'].includes(options.fit) || !(options.fps > 0 && options.fps <= 120)) {
    bad('USAGE', 'invalid job, project identity, narration, fit, or fps');
  }
  const root = rootDir();
  const cfg = loadAgentConfig({ repoRoot: root });
  const agentHome = options.agentHome ?? resolveHome(cfg, process.env, root);
  const store = new JobStore({ home: agentHome, lockWaitMs: cfg.coordinator?.lockWaitMs ?? 5000 });
  let view;
  try { view = await store.read(options.jobId); } catch (error) { bad('JOB_IDENTITY', `cannot read job ${options.jobId}: ${(error as Error).message}`); }
  if (view.consistency !== 'consistent' || !view.record || !view.state) bad('JOB_IDENTITY', `job ${options.jobId} has no consistent record and state`);
  const manifest = view.record.manifest as any;
  const state = view.state;
  if (view.record.id !== options.jobId || manifest?.id !== options.jobId || manifest?.kind !== 'blender.render' || manifest?.scene?.template !== 'reference-orbit' || manifest?.scene?.version !== 1 || manifest?.output?.format !== 'png' || state.id !== options.jobId || state.state !== 'succeeded' || !state.execution) {
    bad('JOB_IDENTITY', `job ${options.jobId} is not a succeeded reference-orbit PNG render`);
  }
  const jobDir = path.join(agentHome, 'jobs', options.jobId);
  const publication = inspectPublication(jobDir, state.execution.executionId);
  if (publication.status === 'none') bad('JOB_NOT_PUBLISHED', `job ${options.jobId} publication is none`);
  const artifactsFile = path.join(jobDir, 'artifacts', 'result', 'artifacts.json');
  const artifactsBytes = fs.readFileSync(artifactsFile);
  if (sha256(artifactsBytes) !== state.execution.artifactsSha256) bad('SHA_MISMATCH', 'artifacts.json hash does not match the succeeded execution');
  let artifacts: Artifacts;
  try { artifacts = JSON.parse(artifactsBytes.toString('utf8')) as Artifacts; } catch { bad('JOB_IDENTITY', 'artifacts.json is not valid JSON'); }
  if (artifacts.jobId !== options.jobId || artifacts.executionId !== state.execution.executionId) bad('JOB_IDENTITY', 'artifacts.json job or execution identity does not match job state');
  const seenNumbers = new Set<number>();
  const seenFiles = new Set<string>();
  for (const frame of artifacts.frames) {
    if (seenNumbers.has(frame.n) || seenFiles.has(frame.file)) bad('FRAMES_DUPLICATE', `duplicate frame number or file: ${frame.n} ${frame.file}`);
    seenNumbers.add(frame.n); seenFiles.add(frame.file);
  }
  if (publication.status === 'conflict') bad('JOB_IDENTITY', `job ${options.jobId} publication execution does not match job state`);
  if (publication.status === 'corrupt') bad('SHA_MISMATCH', `job ${options.jobId} publication failed frame or artifact hash verification`);
  if (publication.status !== 'published') bad('JOB_NOT_PUBLISHED', `job ${options.jobId} publication is ${publication.status}`);
  const profile = manifest.profile;
  if (!profile || !Number.isInteger(profile.frames?.start) || !Number.isInteger(profile.frames?.end) || profile.frames.end < profile.frames.start || !Number.isInteger(profile.width) || !Number.isInteger(profile.height) || !Number.isFinite(profile.fps)) bad('JOB_IDENTITY', 'job manifest profile is invalid');
  const { start, end } = profile.frames;
  if (options.expect?.width !== undefined && options.expect.width !== profile.width || options.expect?.height !== undefined && options.expect.height !== profile.height || options.expect?.fps !== undefined && options.expect.fps !== profile.fps) bad('JOB_IDENTITY', 'job profile does not match expected dimensions or fps');

  const ordered = [...artifacts.frames].sort((a, b) => a.n - b.n);
  const expectedCount = end - start + 1;
  if (ordered.length !== expectedCount || ordered.some((frame, i) => frame.n !== start + i) || (options.expect?.frames !== undefined && ordered.length !== options.expect.frames)) bad('FRAMES_INCOMPLETE', `expected complete frames ${start}..${end}`);
  const hashes = new Set<string>();
  const warnings: string[] = [];
  for (const frame of ordered) {
    if (hashes.has(frame.sha256)) warnings.push(`identical frame content: ${frame.n} sha256 ${frame.sha256}`);
    hashes.add(frame.sha256);
  }

  const parentDir = path.resolve(options.parentDir);
  const target = path.join(parentDir, options.projectId);
  fs.mkdirSync(parentDir, { recursive: true });
  if (fs.existsSync(target)) bad('PROJECT_EXISTS', `project already exists: ${target}`);
  const staging = path.join(parentDir, `.importing-${randomUUID()}`);
  const projectDir = path.join(staging, options.projectId);
  try {
    fs.mkdirSync(path.join(projectDir, 'assets', 'frames'), { recursive: true });
    const version = String(artifacts.identity?.blender?.version ?? 'unknown');
    const templateSha = String(artifacts.identity?.template?.sha256 ?? 'unknown');
    const assets = [];
    for (const [index, frame] of ordered.entries()) {
      const filename = `frame_${String(index + 1).padStart(4, '0')}.png`;
      const rel = `assets/frames/${filename}`;
      const source = path.resolve(jobDir, 'artifacts', 'result', frame.file);
      const base = path.resolve(jobDir, 'artifacts', 'result') + path.sep;
      if (!source.startsWith(base)) bad('JOB_IDENTITY', `unsafe published frame path: ${frame.file}`);
      const dest = path.join(projectDir, rel);
      await copyVerified(source, dest, frame.sha256, frame.bytes);
      options.fault?.(index + 1);
      assets.push({
        id: `frame-${String(index + 1).padStart(4, '0')}`, type: 'image', path: rel, sha256: frame.sha256,
        license: { id: 'LicenseRef-Generated' },
        source: { kind: 'generated', tool: `Blender ${version} Cycles CPU via reel-agent`, notes: `job ${options.jobId}, execution ${state.execution.executionId}, template reference-orbit@1 sha ${templateSha}, artifacts sha ${state.execution.artifactsSha256}` },
      });
    }
    const project = {
      contract: 'reel.project/v1', id: options.projectId, title: options.title, language: 'es',
      output: { width: profile.width, height: profile.height, fps: profile.fps }, theme: 'neutral', voice: options.voice,
      music: { preset: 'none' }, ...(options.timing ? { timing: options.timing } : {}),
      sections: [{ id: 'clip', title: options.title }], narration: [{ id: 'n1', section: 'clip', text: options.narration }], assets,
    };
    const scenes = {
      contract: 'reel.scenes/v1', project: options.projectId,
      scenes: [{ id: 'sequence', section: 'clip', template: 'media.sequence@^1.0.0', params: { frames: assets.map(asset => ({ $asset: asset.id })), fps: options.fps, fit: options.fit } }],
    };
    fs.writeFileSync(path.join(projectDir, 'project.json'), `${JSON.stringify(project, null, 2)}\n`);
    fs.writeFileSync(path.join(projectDir, 'scenes.json'), `${JSON.stringify(scenes, null, 2)}\n`);
    const report = await validateProject(projectDir, { templatesDir: path.join(root, 'templates'), themesDir: path.join(root, 'themes') });
    if (!report.ok) bad('PROJECT_INVALID', JSON.stringify(report.issues));
    if (fs.existsSync(target)) bad('PROJECT_EXISTS', `project already exists: ${target}`);
    fs.renameSync(projectDir, target);
    cleanupRetry(staging);
    return { projectDir: target, frames: ordered.length, warnings };
  } catch (error) {
    cleanupRetry(staging);
    throw error;
  }
}
