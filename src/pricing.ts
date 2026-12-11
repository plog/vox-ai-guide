/**
 * What a turn costs in dollars. The transcript records the model and four token counters;
 * the price list turns them into money. Kept free of `vscode` so the tests can load it:
 * the extension pushes the user's `voxAiGuide.prices` overrides in with setPriceOverrides().
 */

/** Dollars per million tokens. Missing cache rates derive from `input`. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  /** Prompts past this many tokens bill at the long rates (Haiku 5.5). */
  longThreshold?: number;
  longInput?: number;
  longOutput?: number;
}

/** List prices, USD per MTok. Longest matching key wins, so order does not matter. */
const BUILTIN: Record<string, ModelPrice> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    longThreshold: 100_000,
    longInput: 0.5,
    longOutput: 2.5,
  },
  'claude-haiku-4-5': { input: 1, output: 5 },
};

/** A model we have no price for is priced as its family's current member, and flagged. */
const FAMILY_FALLBACK: [RegExp, string][] = [
  [/fable/i, 'claude-fable-5-2'],
  [/opus/i, 'claude-opus-5-5'],
  [/sonnet/i, 'claude-sonnet-5-5'],
  [/haiku/i, 'claude-haiku-5-5'],
];
const DEFAULT_MODEL = 'claude-sonnet-5-5';

let overrides: Record<string, ModelPrice> = {};

/** Validated user overrides: entries without numeric input/output are ignored, not fatal. */
export function setPriceOverrides(raw: unknown): void {
  const out: Record<string, ModelPrice> = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const p = v as Partial<ModelPrice> | undefined;
      if (p && typeof p.input === 'number' && typeof p.output === 'number') {
        const clean: ModelPrice = { input: p.input, output: p.output };
        for (const f of [
          'cacheRead',
          'cacheWrite5m',
          'cacheWrite1h',
          'longThreshold',
          'longInput',
          'longOutput',
        ] as const) {
          if (typeof p[f] === 'number') {
            clean[f] = p[f];
          }
        }
        out[k.toLowerCase()] = clean;
      }
    }
  }
  overrides = out;
}

/** Strips date suffixes and context-window tags: `claude-opus-5-5-20261101[1m]` → base id. */
function normalize(model: string): string {
  return model.toLowerCase().replace(/\[.*?\]/g, '').trim();
}

function lookup(table: Record<string, ModelPrice>, id: string): ModelPrice | undefined {
  let best: string | undefined;
  for (const key of Object.keys(table)) {
    if ((id === key || id.startsWith(key + '-') || id.startsWith(key + '@')) && (!best || key.length > best.length)) {
      best = key;
    }
  }
  return best ? table[best] : undefined;
}

/** The price of a model, and whether it was a guess from its family. */
export function priceOf(model: string | undefined): { price: ModelPrice; guessed: boolean } {
  const id = normalize(model ?? '');
  const exact = lookup(overrides, id) ?? lookup(BUILTIN, id);
  if (exact) {
    return { price: exact, guessed: false };
  }
  const fam = FAMILY_FALLBACK.find(([re]) => re.test(id))?.[1] ?? DEFAULT_MODEL;
  return { price: lookup(overrides, fam) ?? BUILTIN[fam], guessed: true };
}

/** The four counters of one API response, with the cache write split by lifetime. */
export interface TurnTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** Reads a transcript `message.usage` block. Writes without a split count as 5-minute writes. */
export function turnTokens(usage: Record<string, unknown>): TurnTokens {
  const n = (v: unknown) => (typeof v === 'number' && isFinite(v) && v > 0 ? v : 0);
  const write = n(usage.cache_creation_input_tokens);
  const split = usage.cache_creation as Record<string, unknown> | undefined;
  let w1h = split ? n(split.ephemeral_1h_input_tokens) : 0;
  let w5m = split ? n(split.ephemeral_5m_input_tokens) : 0;
  if (w1h + w5m === 0) {
    w5m = write;
  } else if (w1h + w5m < write) {
    w5m += write - (w1h + w5m);
  }
  if (w1h > write && write > 0) {
    w1h = write;
  }
  return {
    input: n(usage.input_tokens),
    output: n(usage.output_tokens),
    cacheRead: n(usage.cache_read_input_tokens),
    cacheWrite5m: w5m,
    cacheWrite1h: w1h,
  };
}

export function promptTokens(t: TurnTokens): number {
  return t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h;
}

/**
 * Dollars for one turn on one model, by component. The long-prompt rate is decided on the
 * whole turn, so the parts always add up to the total — pricing each part on its own put a
 * 150k Haiku turn at the long rate in the total and the short one in the cache split.
 */
export function turnUsdParts(
  t: TurnTokens,
  model: string | undefined,
): { input: number; output: number; read: number; write: number; total: number } {
  const { price } = priceOf(model);
  const long = price.longThreshold !== undefined && promptTokens(t) > price.longThreshold;
  const input = long ? (price.longInput ?? price.input) : price.input;
  const output = long ? (price.longOutput ?? price.output) : price.output;
  const read = price.cacheRead ?? input * 0.1;
  const w5 = price.cacheWrite5m ?? input * 1.25;
  const w1 = price.cacheWrite1h ?? input * 2;
  const parts = {
    input: (t.input * input) / 1_000_000,
    output: (t.output * output) / 1_000_000,
    read: (t.cacheRead * read) / 1_000_000,
    write: (t.cacheWrite5m * w5 + t.cacheWrite1h * w1) / 1_000_000,
  };
  return { ...parts, total: parts.input + parts.output + parts.read + parts.write };
}

/** Dollars for one turn on one model. */
export function turnUsd(t: TurnTokens, model: string | undefined): number {
  return turnUsdParts(t, model).total;
}

/**
 * What the next message would cost on its input side alone, given the context it will carry.
 * Warm cache: the context is read back. Cold cache: the whole context is written again, at the
 * rate of the lifetime the chat uses. This is the figure that makes "come back after lunch" visible.
 */
export function nextTurnInputUsd(
  contextTokens: number,
  model: string | undefined,
  warm: boolean,
  ttl: '5m' | '1h',
): number {
  const t: TurnTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  if (warm) {
    t.cacheRead = contextTokens;
  } else if (ttl === '1h') {
    t.cacheWrite1h = contextTokens;
  } else {
    t.cacheWrite5m = contextTokens;
  }
  return turnUsd(t, model);
}

/** `$0.004`, `$0.42`, `$12.30`, `$1,240` — precision that matches the size. */
export function usd(v: number): string {
  if (!isFinite(v) || v <= 0) {
    return '$0';
  }
  if (v < 0.01) {
    return '<$0.01';
  }
  if (v < 100) {
    return `$${v.toFixed(2)}`;
  }
  return `$${Math.round(v).toLocaleString('en-US')}`;
}
