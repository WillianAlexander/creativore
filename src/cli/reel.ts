#!/usr/bin/env node
// reel CLI: doctor, validate, templates, stage, preview. Later phases add prepare / run / status.
// Exit codes: 0 ready (warnings allowed) · 1 a check failed · 2 usage or configuration error.
import fs from 'node:fs';
import path from 'node:path';
import { findConfigFile, loadConfig } from '../config/config.js';
import { formatValidation } from '../contracts/format.js';
import { validateProject } from '../contracts/validate.js';
import { formatDoctor, runDoctor } from '../doctor/doctor.js';
import { formatIssues } from '../contracts/format.js';
import { LemoRenderer } from '../render/lemo.js';
import { projectDirFor, stageProject } from '../stage/stage-project.js';
import { TemplateRegistry } from '../templates/registry.js';
import { runVoice } from '../voice/pipeline.js';
import { runAudio } from '../audio/pipeline.js';
import { runClipSafe } from '../clip/pipeline.js';
import * as production from '../production/production.js';
import { finalQc } from '../package/qc.js';
import { EngineError } from '../shared/errors.js';
import { ENGINE_VERSION } from '../shared/meta.js';

const USAGE = `reel ${ENGINE_VERSION}

usage:
  reel doctor [--json] [--config <engine.config.json>]   check Node, FFmpeg, ffprobe, Python, Lemo-Opuscar, Chromium, models
  reel validate <project-dir|project-id> [--json] [--templates <dir>] [--config <file>]
                                                         validate project.json + scenes.json and every cross-reference
  reel templates [--json] [--templates <dir>]             list registered templates
  reel voice <project> [--provider kokoro|edge|file] [--no-asr] [--force] [--json]
                                                         narration audio, speech check, voice timeline and SRT
  reel audio <project> [--force] [--json]                  mix narration, music and effects; master to WAV + AAC; QC report
  reel clip <clip-dir|clip-id> [--script-only] [--rewrite] [--no-asr] [--json]
                                                         existing video → subtitles, music and narration from a brief
                                                         (clip.json) → out/<id>/<id>.mp4
  reel produce <project> [--force [stage,…]] [--json]     full production: prepare + run → out/<id>/<id>.mp4
  reel prepare <project> [--force [stage,…]] [--json]     validate → voice → stage; writes prepare.lock.json
  reel run <project> [--stage <id>] [--force [stage,…]] [--json]
                                                         render → audio → mux → qc → finalize (resumes; refuses stale prepare)
  reel status <project> [--json]                          stage table: status, up to date, reason, time
  reel qc <project> [--json]                              final QC of the current MP4 (build/<id>/package)
  reel report <project> [--json]                          production report (complete only after QC passes)
  reel stage <project> [--out <dir>] [--templates <dir>] [--timing auto|voice|estimate] [--json]
                                                         validate, resolve and write a runnable stage folder (no render)
  reel preview <project> --at <t,t,…> [--out <dir>] [--templates <dir>] [--timing auto|voice|estimate] [--json]
                                                         stage, then render stills + events + reading check with Lemo
  reel --version
  reel --help

Exit codes: 0 ready / valid · 1 a check failed / invalid project · 2 usage/configuration error.`;

function takeFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

function takeValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) throw new EngineError('USAGE', `${name} needs a value`);
  args.splice(i, 2);
  return v;
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  const json = takeFlag(args, '--json');
  if (takeFlag(args, '--version')) {
    process.stdout.write(json ? JSON.stringify({ version: ENGINE_VERSION }) + '\n' : `${ENGINE_VERSION}\n`);
    return 0;
  }
  if (takeFlag(args, '--help') || takeFlag(args, '-h') || args.length === 0) {
    process.stdout.write(USAGE + '\n');
    return 0;
  }
  const cmd = args.shift();
  switch (cmd) {
    case 'doctor': {
      const configArg = takeValue(args, '--config');
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      const file = findConfigFile(process.cwd(), configArg);
      const cfg = loadConfig(file);
      const report = await runDoctor(cfg, file);
      process.stdout.write(json ? JSON.stringify(report, null, 2) + '\n' : formatDoctor(report) + '\n');
      return report.ok ? 0 : 1;
    }
    case 'validate': {
      const configArg = takeValue(args, '--config');
      const templatesArg = takeValue(args, '--templates');
      const target = args.shift();
      if (!target) throw new EngineError('USAGE', 'validate needs a project folder or id');
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      const file = findConfigFile(process.cwd(), configArg);
      const cfg = loadConfig(file);
      // a bare id (no path separator) refers to <paths.projects>/<id>
      const dir = projectDirFor(cfg, target);
      const report = await validateProject(dir, {
        templatesDir: templatesArg ? path.resolve(templatesArg) : cfg.paths.templates,
        themesDir: cfg.paths.themes,
        preferCanvas2d: cfg.render.preferCanvas2d,
      });
      process.stdout.write(json ? JSON.stringify(report, null, 2) + '\n' : formatValidation(report) + '\n');
      return report.ok ? 0 : 1;
    }
    case 'templates': {
      const configArg = takeValue(args, '--config');
      const extra = takeValue(args, '--templates');
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      const cfg = loadConfig(findConfigFile(process.cwd(), configArg));
      const reg = await TemplateRegistry.discover([...(extra ? [path.resolve(extra)] : []), cfg.paths.templates]);
      const list = reg.list();
      if (json) process.stdout.write(JSON.stringify({ templates: list, issues: reg.issues }, null, 2) + '\n');
      else process.stdout.write(list.map(t => `${t.valid ? '  ' : '! '}${t.id.padEnd(26)} ${t.version.padEnd(8)} ${t.kind.padEnd(9)} api ${t.api}  ${t.title}`).join('\n') + '\n');
      return reg.issues.some(i => i.severity === 'error') ? 1 : 0;
    }
    case 'voice': {
      const configArg = takeValue(args, '--config');
      const provider = takeValue(args, '--provider');
      const noAsr = takeFlag(args, '--no-asr');
      const force = takeFlag(args, '--force');
      const target = args.shift();
      if (!target) throw new EngineError('USAGE', 'voice needs a project folder or id');
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      if (provider && !['kokoro', 'edge', 'file'].includes(provider)) throw new EngineError('USAGE', '--provider must be kokoro, edge or file');
      const cfg = loadConfig(findConfigFile(process.cwd(), configArg));
      const res = await runVoice(cfg, projectDirFor(cfg, target), { ...(provider ? { provider: provider as 'kokoro' | 'edge' | 'file' } : {}), noAsr, force });
      const summary = { ok: res.ok, project: res.project ?? null, voiceDir: res.voiceDir ?? null, srt: res.srt ?? null, stats: res.stats ?? null,
        lines: res.manifest?.lines.map(l => ({ id: l.id, provider: l.provider, voice: l.voice, duration: l.duration, cached: l.cached, asr: l.asr })) ?? [], issues: res.issues };
      if (json) process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
      else {
        const out = [`${res.ok ? 'VOICED' : 'VOICE FAILED'} ${res.project ?? ''}${res.voiceDir ? ` → ${res.voiceDir}` : ''}`];
        if (res.stats) out.push(`${res.stats.lines} lines (${res.stats.synthesised} new, ${res.stats.cached} cached) · speech ${res.stats.speech} s · film ${res.stats.dur} s · ${JSON.stringify(res.stats.providers)}`);
        for (const l of summary.lines) out.push(`  ${l.id.padEnd(10)} ${String(l.duration).padStart(7)} s  ${l.provider}/${l.voice}  asr ${l.asr?.status ?? '-'}${l.asr?.score !== undefined ? ` ${l.asr.score}` : ''}`);
        if (res.srt) out.push(`srt: ${res.srt}`);
        if (res.issues.length) out.push('', formatIssues(res.issues));
        process.stdout.write(out.join('\n') + '\n');
      }
      return res.ok ? 0 : 1;
    }
    case 'clip': {
      const configArg = takeValue(args, '--config');
      const scriptOnly = takeFlag(args, '--script-only');
      const rewrite = takeFlag(args, '--rewrite');
      const noAsr = takeFlag(args, '--no-asr');
      const target = args.shift();
      if (!target) throw new EngineError('USAGE', 'clip needs a clip folder (with clip.json) or the id of one under clips/');
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      const cfg = loadConfig(findConfigFile(process.cwd(), configArg));
      // a bare id (no path separator) refers to <root>/clips/<id>
      const dir = /[\\/]/.test(target) || fs.existsSync(path.join(target, 'clip.json')) ? path.resolve(target) : path.join(cfg.root, 'clips', target);
      const res = await runClipSafe(cfg, dir, { scriptOnly, rewrite, noAsr, ...(json ? {} : { log: (l: string) => process.stdout.write(`${l}\n`) }) });
      if (json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      else {
        const out: string[] = [];
        if (res.ok && scriptOnly && res.script) {
          out.push('', ...res.script.lines.map(l => `  ${l.id}  ${l.text}`), '', `SCRIPT READY → ${res.script.file} (edit it freely, then run without --script-only)`);
        } else out.push(`${res.ok ? 'CLIP OK' : 'CLIP FAILED'} ${res.clip?.id ?? ''}${res.out ? ` → ${res.out}` : ''}`);
        if (res.issues.length) out.push('', formatIssues(res.issues));
        process.stdout.write(out.join('\n') + '\n');
      }
      return res.ok ? 0 : 1;
    }
    case 'audio': {
      const configArg = takeValue(args, '--config');
      const force = takeFlag(args, '--force');
      const target = args.shift();
      if (!target) throw new EngineError('USAGE', 'audio needs a project folder or id');
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      const cfg = loadConfig(findConfigFile(process.cwd(), configArg));
      const res = await runAudio(cfg, target, { force });
      const r = res.report;
      if (json) process.stdout.write(JSON.stringify({ ok: res.ok, audioDir: res.audioDir ?? null, report: r ?? null, issues: res.issues }, null, 2) + '\n');
      else {
        const out = [`${res.ok ? 'AUDIO OK' : 'AUDIO FAILED'} ${r?.project ?? ''}${res.audioDir ? ` → ${res.audioDir}` : ''}${r?.cached ? ' (cached)' : ''}`];
        if (r) {
          const f = (r.mastering as { final: { master: { integrated: number; truePeak: number }; aac: { integrated: number; truePeak: number } } }).final;
          out.push(`master ${f.master.integrated} LUFS / ${f.master.truePeak} dBTP · AAC ${f.aac.integrated} LUFS / ${f.aac.truePeak} dBTP · ducking ${JSON.stringify((r.ducking as { measuredDb: unknown }).measuredDb)} dB`);
          for (const c of r.qc) out.push(`  ${c.status.toUpperCase().padEnd(4)} ${c.id.padEnd(15)} ${c.detail}`);
          out.push(`outputs: ${Object.values(r.outputs).map(o => o.file).join(', ')}`);
        }
        if (res.issues.length) out.push('', formatIssues(res.issues));
        process.stdout.write(out.join('\n') + '\n');
      }
      return res.ok ? 0 : 1;
    }
    case 'produce':
    case 'prepare':
    case 'run': {
      const configArg = takeValue(args, '--config');
      const only = cmd === 'run' ? takeValue(args, '--stage') : undefined;
      let force: 'all' | string[] | undefined;
      const fi = args.indexOf('--force');
      if (fi >= 0) {
        const next = args[fi + 1];
        const known = [...production.PREPARE_STAGES, ...production.RUN_STAGES];
        const list = next && !next.startsWith('--') ? next.split(',') : null;
        if (list && list.every(x => known.includes(x))) {
          force = list;
          args.splice(fi, 2);
        } else {
          force = 'all';
          args.splice(fi, 1);
        }
      }
      const target = args.shift();
      if (!target) throw new EngineError('USAGE', `${cmd} needs a project folder or id`);
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      const cfg = loadConfig(findConfigFile(process.cwd(), configArg));
      const ac = new AbortController();
      const onSig = (): void => ac.abort();
      process.once('SIGINT', onSig);
      try {
        const opts = { ...(force ? { force } : {}), signal: ac.signal };
        const results: Array<[string, Awaited<ReturnType<typeof production.run>>['result'] | null]> = [];
        let handle: production.ProductionHandle;
        if (cmd === 'prepare') {
          const r = await production.prepare(cfg, target, opts);
          handle = r.handle;
          results.push(['prepare', r.result]);
        } else if (cmd === 'run') {
          const r = await production.run(cfg, target, { ...opts, ...(only ? { only } : {}) });
          handle = r.handle;
          results.push(['run', r.result]);
        } else {
          const r = await production.produce(cfg, target, opts);
          handle = r.handle;
          results.push(['prepare', r.prepare], ['run', r.run]);
        }
        const report = production.buildReport(handle);
        const ok = results.every(([, r]) => r?.ok !== false) && (cmd === 'prepare' || report.complete);
        if (json) process.stdout.write(JSON.stringify({ ok, results: Object.fromEntries(results), report }, null, 2) + '\n');
        else {
          const out = [`${ok ? (cmd === 'prepare' ? 'PREPARED' : 'PRODUCED') : 'NOT COMPLETE'} ${handle.projectId}`];
          for (const st of report.stages) out.push(`  ${st.status.padEnd(9)} ${st.id.padEnd(9)} ${st.ms !== null && st.status === 'completed' ? `${(st.ms / 1000).toFixed(1)} s`.padStart(8) : ''.padStart(8)}  ${st.reason ?? ''}${st.error ? ` — ${st.error.code}: ${st.error.message.split('\n')[0]}` : ''}`);
          if (report.complete) out.push('', `→ ${handle.paths.out}`, ...report.outputs.map(o => `  ${o.path}  ${o.bytes} B  ${o.sha256.slice(0, 12)}`));
          process.stdout.write(out.join('\n') + '\n');
        }
        return ok ? 0 : 1;
      } finally {
        process.removeListener('SIGINT', onSig);
      }
    }
    case 'status':
    case 'report':
    case 'qc': {
      const configArg = takeValue(args, '--config');
      const target = args.shift();
      if (!target) throw new EngineError('USAGE', `${cmd} needs a project folder or id`);
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      const cfg = loadConfig(findConfigFile(process.cwd(), configArg));
      if (cmd === 'status') {
        const s = await production.status(cfg, target);
        if (json) process.stdout.write(JSON.stringify({ project: s.handle.projectId, prepared: s.prepared, stages: s.stages, complete: s.report.complete }, null, 2) + '\n');
        else process.stdout.write([`${s.handle.projectId} · prepared: ${s.prepared ? 'yes' : 'no'} · complete: ${s.report.complete ? 'yes' : 'no'}`, ...s.stages.map(x => `  ${x.status.padEnd(9)} ${x.id.padEnd(9)} ${x.upToDate ? 'up to date' : `needs run: ${x.reason}`}`)].join('\n') + '\n');
        return 0;
      }
      const h = production.open(cfg, target);
      if (cmd === 'report') {
        const r = production.buildReport(h);
        if (json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
        else process.stdout.write([`${r.project} · complete: ${r.complete ? 'yes' : 'no'} · QC: ${r.qc ? (r.qc.ok ? 'passed' : 'FAILED') : 'not run'}`, ...r.stages.map(x => `  ${x.status.padEnd(9)} ${x.id.padEnd(9)} ${x.ms !== null ? `${(x.ms / 1000).toFixed(1)} s` : ''}  ${x.reason ?? ''}`), ...r.outputs.map(o => `  ${o.path}`)].join('\n') + '\n');
        return r.complete ? 0 : 1;
      }
      // qc: run the final QC again on the current package (stage records are not changed)
      const qcStage = (await import('../production/stages.js')).buildStages(cfg, h.paths.project).stages.find(x => x.id === 'qc')!;
      try {
        await qcStage.run({ signal: new AbortController().signal, deps: {} });
      } catch {
        /* report written either way */
      }
      const q = JSON.parse(fs.readFileSync(path.join(h.paths.qc, 'qc.json'), 'utf8')) as Awaited<ReturnType<typeof finalQc>>;
      if (json) process.stdout.write(JSON.stringify(q, null, 2) + '\n');
      else process.stdout.write([`QC ${q.ok ? 'PASSED' : 'FAILED'} ${q.file} (${q.summary.ok} ok, ${q.summary.warn} warn, ${q.summary.fail} fail)`, ...q.checks.map(c => `  ${c.status.toUpperCase().padEnd(4)} ${c.id.padEnd(17)} ${c.detail}`)].join('\n') + '\n');
      return q.ok ? 0 : 1;
    }
    case 'stage':
    case 'preview': {
      const configArg = takeValue(args, '--config');
      const timing = takeValue(args, '--timing');
      if (timing && !['auto', 'voice', 'estimate'].includes(timing)) throw new EngineError('USAGE', '--timing must be auto, voice or estimate');
      const extra = takeValue(args, '--templates');
      const out = takeValue(args, '--out');
      const at = cmd === 'preview' ? takeValue(args, '--at') : undefined;
      const target = args.shift();
      if (!target) throw new EngineError('USAGE', `${cmd} needs a project folder or id`);
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      if (cmd === 'preview' && !at) throw new EngineError('USAGE', 'preview needs --at <seconds,seconds,…>');
      const times = at ? at.split(',').map(Number) : [];
      if (times.some(t => !Number.isFinite(t) || t < 0)) throw new EngineError('USAGE', '--at takes non-negative seconds separated by commas');
      const cfg = loadConfig(findConfigFile(process.cwd(), configArg));
      const st = await stageProject(cfg, target, { templateRoots: extra ? [path.resolve(extra)] : [], ...(cmd === 'stage' && out ? { out } : {}), ...(timing ? { timing: timing as 'auto' | 'voice' | 'estimate' } : {}) });
      const summary: Record<string, unknown> = {
        ok: st.resolve.ok,
        project: st.resolve.project?.id ?? null,
        stageDir: st.stageDir,
        dur: st.resolve.resolved?.dur ?? null,
        timelineSource: st.resolve.resolved?.timelineSource ?? null,
        scenes: st.resolve.resolved?.scenes.map(s => ({ id: s.id, template: `${s.template.id}@${s.template.version}`, t0: s.t0, t1: s.t1 })) ?? [],
        files: st.manifest?.files.length ?? 0,
        issues: st.resolve.issues,
      };
      if (st.stageDir && cmd === 'preview') {
        const r = LemoRenderer.fromConfig(cfg);
        const size = { width: st.resolve.resolved!.output.width, height: st.resolve.resolved!.output.height };
        const stillsDir = path.resolve(out ?? path.join(path.dirname(st.stageDir), 'preview'));
        summary.stills = await r.stills(st.stageDir, times, stillsDir, size);
        const ev = await r.exportEvents(st.stageDir, size);
        summary.events = { dur: ev.dur, count: ev.ev.length, types: [...new Set(ev.ev.map(e => e.type))].sort() };
        summary.readcheck = await r.readcheck(st.stageDir, size);
      }
      if (json) process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
      else {
        const lines = [`${st.resolve.ok ? 'STAGED' : 'NOT STAGED'} ${summary.project ?? ''} → ${st.stageDir ?? '-'}`];
        if (st.resolve.resolved) lines.push(`dur ${st.resolve.resolved.dur} s (${st.resolve.resolved.timelineSource}) · ${st.resolve.resolved.scenes.length} scenes · ${summary.files} files`);
        for (const s of (summary.scenes as Array<{ id: string; template: string; t0: number; t1: number }>)) lines.push(`  ${String(s.t0).padStart(7)} → ${String(s.t1).padStart(7)}  ${s.id.padEnd(18)} ${s.template}`);
        if (st.resolve.issues.length) lines.push('', formatIssues(st.resolve.issues));
        if (summary.stills) lines.push('', 'stills:', ...(summary.stills as string[]).map(f => `  ${f}`));
        if (summary.events) lines.push(`events: ${JSON.stringify(summary.events)}`);
        if (summary.readcheck) lines.push(`readcheck: ${(summary.readcheck as { ok: boolean }).ok ? 'OK' : 'FAIL'}`);
        process.stdout.write(lines.join('\n') + '\n');
      }
      const rc = summary.readcheck as { ok: boolean } | undefined;
      return st.resolve.ok && (!rc || rc.ok) ? 0 : 1;
    }
    default:
      throw new EngineError('USAGE', `unknown command: ${cmd}`, 'available: doctor, validate, templates, voice, audio, stage, preview, produce, prepare, run, status, qc, report; see reel --help');
  }
}

main(process.argv.slice(2)).then(
  code => { process.exitCode = code; },
  (e: unknown) => {
    const err = e instanceof EngineError ? e : new EngineError('USAGE', (e as Error)?.message ?? String(e));
    const json = process.argv.includes('--json');
    if (json) process.stdout.write(JSON.stringify({ ok: false, error: err.toJSON() }) + '\n');
    else process.stderr.write(`reel: ${err.message}${err.hint ? `\n  → ${err.hint}` : ''}\n`);
    process.exitCode = 2;
  },
);
