// Script provider backed by Claude through the Anthropic API. Credentials come from the environment
// (ANTHROPIC_API_KEY, or a profile from `ant auth login`); nothing is read from clip.json.
import Anthropic from '@anthropic-ai/sdk';
import { EngineError } from '../shared/errors.js';
import type { ScriptProvider, ScriptRequest } from './script.js';

const DEFAULT_MODEL = 'claude-opus-5-5';

const LINES_SCHEMA = {
  type: 'object',
  properties: { lines: { type: 'array', items: { type: 'string' } } },
  required: ['lines'],
  additionalProperties: false,
} as const;

function stamp(t: number): string {
  return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
}

function userContent(req: ScriptRequest): Anthropic.Beta.BetaContentBlockParam[] {
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
  for (const f of req.frames) {
    blocks.push({ type: 'text', text: `Still at ${stamp(f.t)}:` });
    blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpeg.toString('base64') } });
  }
  blocks.push({ type: 'text', text: `Brief from the client:\n\n${req.prompt}` });
  return blocks;
}

export function anthropicProvider(client: Anthropic = new Anthropic()): ScriptProvider {
  return {
    name: 'anthropic',
    defaultModel: DEFAULT_MODEL,
    async write(req) {
      let res: Anthropic.Beta.BetaMessage;
      try {
        res = await client.beta.messages.create({
          model: req.model,
          max_tokens: 16000,
          // a request the model declines is retried on the fallback the API picks, inside the same call
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          system: req.system,
          messages: [{ role: 'user', content: userContent(req) }],
          output_config: { format: { type: 'json_schema', schema: LINES_SCHEMA } },
        });
      } catch (e) {
        if (e instanceof Anthropic.AuthenticationError) {
          throw new EngineError('DEPENDENCY_NOT_READY', 'the Anthropic API rejected the credentials', 'set ANTHROPIC_API_KEY in the environment (never in clip.json), or write script.json by hand with "source": "manual"');
        }
        if (e instanceof Anthropic.RateLimitError) throw new EngineError('STAGE_FAILED', `the Anthropic API is rate limiting this account: ${e.message}`, 'wait and run the clip again');
        if (e instanceof Anthropic.APIError) throw new EngineError('STAGE_FAILED', `the Anthropic API returned ${e.status ?? 'an error'}: ${e.message}`);
        throw new EngineError('DEPENDENCY_NOT_READY', `could not reach the Anthropic API: ${(e as Error).message}`, 'set ANTHROPIC_API_KEY in the environment, or write script.json by hand with "source": "manual"');
      }
      if (res.stop_reason === 'refusal') throw new EngineError('STAGE_FAILED', `the model declined to write this script${res.stop_details?.explanation ? `: ${res.stop_details.explanation}` : ''}`, 'change the brief, or write script.json by hand');
      if (res.stop_reason === 'max_tokens') throw new EngineError('STAGE_FAILED', 'the script was cut off before it ended');
      const text = res.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('');
      let lines: unknown;
      try {
        lines = (JSON.parse(text) as { lines?: unknown }).lines;
      } catch {
        throw new EngineError('STAGE_FAILED', `the model did not answer with the expected JSON: ${text.slice(0, 200)}`);
      }
      if (!Array.isArray(lines) || lines.some(l => typeof l !== 'string')) throw new EngineError('STAGE_FAILED', 'the model answered without a list of lines');
      return { lines: lines as string[], model: res.model };
    },
  };
}
