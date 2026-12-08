// Parameter references: {"$bind": "content.path[0].x"} → value from project.content; {"$asset": "id"} → resolved asset.
import { ptr } from './issues.js';
import type { Asset, JsonObject, JsonValue, ResolvedAsset } from './types.js';

export type PathToken = string | number;

/** "content.a.b[2].c" → ["a", "b", 2, "c"] (the leading "content" is the root). */
export function parseBindPath(expr: string): PathToken[] | null {
  if (!/^content(\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*$/.test(expr)) return null;
  const tokens: PathToken[] = [];
  const re = /\.([A-Za-z_][A-Za-z0-9_]*)|\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(expr.slice('content'.length)))) tokens.push(m[1] !== undefined ? m[1] : Number(m[2]));
  return tokens;
}

export function lookup(root: JsonValue | undefined, tokens: PathToken[]): { found: boolean; value?: JsonValue; failedAt?: string } {
  let cur: JsonValue | undefined = root;
  let walked = 'content';
  for (const t of tokens) {
    const next = typeof t === 'number' ? `${walked}[${t}]` : `${walked}.${t}`;
    if (typeof t === 'number') {
      if (!Array.isArray(cur) || t >= cur.length) return { found: false, failedAt: next };
      cur = cur[t];
    } else {
      if (cur === null || typeof cur !== 'object' || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, t)) return { found: false, failedAt: next };
      cur = (cur as JsonObject)[t];
    }
    walked = next;
  }
  return { found: true, value: cur as JsonValue };
}

export interface BindProblem {
  code: 'BIND_INVALID' | 'BIND_UNRESOLVED' | 'ASSET_UNKNOWN' | 'ASSET_UNUSABLE';
  /** JSON Pointer relative to the params object. */
  pointer: string;
  message: string;
}

/** Replaces every {$bind}/{$asset} inside params. Unresolvable references are reported and left as null. */
export function resolveParams(
  params: JsonObject,
  content: JsonObject | undefined,
  assets: Map<string, Asset>,
  /** Ids declared in project.assets, usable or not (to tell "undeclared" from "declared but broken"). */
  declared: ReadonlySet<string> = new Set(assets.keys()),
): { value: JsonObject; problems: BindProblem[]; bindings: number; assetRefs: string[] } {
  const problems: BindProblem[] = [];
  let bindings = 0;
  const assetRefs: string[] = [];
  const walk = (v: JsonValue, at: Array<string | number>): JsonValue => {
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...at, i]));
    if (v !== null && typeof v === 'object') {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === '$bind') {
        bindings++;
        const expr = v.$bind;
        const tokens = typeof expr === 'string' ? parseBindPath(expr) : null;
        if (!tokens) {
          problems.push({ code: 'BIND_INVALID', pointer: ptr(...at), message: `invalid binding ${JSON.stringify(expr)}; use "content.key[0].key"` });
          return null;
        }
        const r = lookup(content ?? {}, tokens);
        if (!r.found) {
          problems.push({ code: 'BIND_UNRESOLVED', pointer: ptr(...at), message: `${expr} does not exist in project content (missing at ${r.failedAt})` });
          return null;
        }
        return r.value!;
      }
      if (keys.length === 1 && keys[0] === '$asset') {
        const id = v.$asset;
        const a = typeof id === 'string' ? assets.get(id) : undefined;
        if (!a) {
          if (typeof id === 'string' && declared.has(id)) {
            problems.push({ code: 'ASSET_UNUSABLE', pointer: ptr(...at), message: `asset "${id}" is declared but failed its checks (see project.json /assets)` });
          } else {
            problems.push({ code: 'ASSET_UNKNOWN', pointer: ptr(...at), message: `asset ${JSON.stringify(id)} is not declared in project.assets` });
          }
          return null;
        }
        assetRefs.push(a.id);
        const resolved: ResolvedAsset = { asset: a.id, type: a.type, path: a.path };
        return resolved as unknown as JsonValue;
      }
      const out: JsonObject = {};
      for (const k of keys) out[k] = walk((v as JsonObject)[k]!, [...at, k]);
      return out;
    }
    return v;
  };
  return { value: walk(params, []) as JsonObject, problems, bindings, assetRefs };
}
