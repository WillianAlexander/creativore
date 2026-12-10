#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { BridgeError, importAgentFrames, type ImportAgentFramesOptions } from './agent-frames.js';

const USAGE = 'usage: reel-bridge import --job <id> --parent <dir> --id <project-id> --title <title> --narration <text> --fit <fps|stretch|loop> --fps <number> [--expect-frames <n>] [--expect-size <WxH>] [--json]';

function parse(argv: string[]): { options: ImportAgentFramesOptions; json: boolean } {
  if (argv.shift() !== 'import') throw new BridgeError('USAGE', USAGE);
  const values = new Map<string, string>();
  let json = false;
  while (argv.length) {
    const flag = argv.shift()!;
    if (flag === '--json') { json = true; continue; }
    if (!['--job', '--parent', '--id', '--title', '--narration', '--fit', '--fps', '--expect-frames', '--expect-size'].includes(flag)) throw new BridgeError('USAGE', `unknown option ${flag}; ${USAGE}`);
    const value = argv.shift();
    if (!value || value.startsWith('--') || values.has(flag)) throw new BridgeError('USAGE', `missing or repeated value for ${flag}; ${USAGE}`);
    values.set(flag, value);
  }
  const need = (flag: string): string => { const value = values.get(flag); if (!value) throw new BridgeError('USAGE', `${flag} is required; ${USAGE}`); return value; };
  const fps = Number(need('--fps'));
  if (!Number.isFinite(fps)) throw new BridgeError('USAGE', '--fps must be numeric');
  const fit = need('--fit');
  if (!['fps', 'stretch', 'loop'].includes(fit)) throw new BridgeError('USAGE', '--fit must be fps, stretch, or loop');
  const options: ImportAgentFramesOptions = {
    jobId: need('--job'), parentDir: need('--parent'), projectId: need('--id'), title: need('--title'), narration: need('--narration'),
    voice: { provider: 'kokoro', voice: 'em_alex', lang: 'es' }, fit: fit as ImportAgentFramesOptions['fit'], fps,
  };
  const expectedFrames = values.get('--expect-frames');
  if (expectedFrames !== undefined) {
    const frames = Number(expectedFrames);
    if (!Number.isInteger(frames) || frames < 1) throw new BridgeError('USAGE', '--expect-frames must be a positive integer');
    options.expect = { frames };
  }
  const size = values.get('--expect-size');
  if (size !== undefined) {
    const match = /^(\d+)x(\d+)$/.exec(size);
    if (!match) throw new BridgeError('USAGE', '--expect-size must be WIDTHxHEIGHT');
    options.expect = { ...options.expect, width: Number(match[1]), height: Number(match[2]) };
  }
  return { options, json };
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let json = argv.includes('--json');
  try {
    const parsed = parse([...argv]);
    json = parsed.json;
    const result = await importAgentFrames(parsed.options);
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    return 0;
  } catch (error) {
    const code = error instanceof BridgeError ? error.code : 'JOB_IDENTITY';
    const message = error instanceof Error ? error.message : String(error);
    const output = { ok: false, error: { code, message } };
    if (json) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    else process.stderr.write(`${code}: ${message}\n`);
    return code === 'USAGE' ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
