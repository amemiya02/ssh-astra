/**
 * Deterministic, zero-dependency property-based testing engine with shrinking.
 *
 * Every `forAll` run uses a fixed seed so failures reproduce identically across
 * machines and CI runs, and shrinks any counterexample down to a minimal input.
 */

export interface Prng {
  /** Uniform uint32 in `[0, 2^32)`. */
  nextU32(): number;
  /** Uniform float in `[0, 1)`. */
  nextFloat(): number;
  /** Uniform integer in `[min, max]` (inclusive). */
  int(min: number, max: number): number;
  /** Bernoulli trial with probability `p`. */
  bool(p?: number): boolean;
  /** Picks one item uniformly from a non-empty array. */
  pick<T>(items: readonly T[]): T;
}

/** Seeded Mulberry32 PRNG — fast, small state, good statistical quality. */
export function createPrng(seed: number): Prng {
  let state = seed >>> 0;
  const nextU32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextFloat = (): number => nextU32() / 0x1_0000_0000;
  const int = (min: number, max: number): number => {
    if (max <= min) return min;
    const span = max - min + 1;
    return min + Math.floor(nextFloat() * span);
  };
  const bool = (p = 0.5): boolean => nextFloat() < p;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  return { nextU32, nextFloat, int, bool, pick };
}

export interface Arbitrary<T> {
  generate(rng: Prng, size: number): T;
  shrink?(value: T): Iterable<T>;
}

function* shrinkInt(n: number, min: number, max: number): Iterable<number> {
  if (n === 0 || (min > 0 && n === min) || (max < 0 && n === max)) return;
  const target = min <= 0 && max >= 0 ? 0 : min > 0 ? min : max;
  if (target !== n) yield target;
  let diff = n - target;
  while (Math.abs(diff) > 1) {
    diff = Math.trunc(diff / 2);
    const candidate = n - diff;
    if (candidate >= min && candidate <= max && candidate !== n) yield candidate;
  }
}

function* shrinkString(s: string): Iterable<string> {
  if (s.length === 0) return;
  yield "";
  const half = Math.floor(s.length / 2);
  if (half > 0) {
    yield s.slice(0, half);
    yield s.slice(half);
  }
  for (let i = 0; i < Math.min(s.length, 16); i++) {
    yield s.slice(0, i) + s.slice(i + 1);
  }
}

function* shrinkArray<T>(items: readonly T[], elemShrink?: (v: T) => Iterable<T>): Iterable<T[]> {
  if (items.length === 0) return;
  yield [];
  const half = Math.floor(items.length / 2);
  if (half > 0) {
    yield items.slice(0, half);
    yield items.slice(half);
  }
  for (let i = 0; i < Math.min(items.length, 12); i++) {
    yield [...items.slice(0, i), ...items.slice(i + 1)];
  }
  if (elemShrink) {
    for (let i = 0; i < Math.min(items.length, 8); i++) {
      for (const smaller of elemShrink(items[i]!)) {
        yield [...items.slice(0, i), smaller, ...items.slice(i + 1)];
        break;
      }
    }
  }
}

const ASCII_ALPHABET =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./:@# \t'\"\\;$`|&()[]{}<>!~";
const IDENT_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789-_";
const UNICODE_EXTRAS = ["中", "文", "é", "ñ", "🚀", "🔥", "𝔘", "𠀀", "α", "Ж", "한", "日"];

export const arb = {
  constant<T>(value: T): Arbitrary<T> {
    return { generate: () => value };
  },

  constantFrom<T>(...values: readonly T[]): Arbitrary<T> {
    return { generate: (rng) => rng.pick(values) };
  },

  boolean(): Arbitrary<boolean> {
    return {
      generate: (rng) => rng.bool(),
      *shrink(v) {
        if (v) yield false;
      },
    };
  },

  integer(min = -1000, max = 1000): Arbitrary<number> {
    return {
      generate: (rng) => rng.int(min, max),
      shrink: (n) => shrinkInt(n, min, max),
    };
  },

  nat(max = 1000): Arbitrary<number> {
    return arb.integer(0, max);
  },

  stringFrom(alphabet: string, minLen = 0, maxLen = 32): Arbitrary<string> {
    return {
      generate: (rng, size) => {
        const cap = Math.min(maxLen, Math.max(minLen, size));
        const len = rng.int(minLen, cap);
        let out = "";
        for (let i = 0; i < len; i++) {
          out += alphabet[rng.int(0, alphabet.length - 1)]!;
        }
        return out;
      },
      shrink: (s) => shrinkString(s),
    };
  },

  ident(minLen = 1, maxLen = 16): Arbitrary<string> {
    return arb.stringFrom(IDENT_ALPHABET, minLen, maxLen);
  },

  asciiString(minLen = 0, maxLen = 40): Arbitrary<string> {
    return arb.stringFrom(ASCII_ALPHABET, minLen, maxLen);
  },

  unicodeString(minLen = 0, maxLen = 24): Arbitrary<string> {
    return {
      generate: (rng, size) => {
        const cap = Math.min(maxLen, Math.max(minLen, size));
        const len = rng.int(minLen, cap);
        let out = "";
        for (let i = 0; i < len; i++) {
          out += rng.bool(0.3)
            ? rng.pick(UNICODE_EXTRAS)
            : ASCII_ALPHABET[rng.int(0, ASCII_ALPHABET.length - 1)]!;
        }
        return out;
      },
      shrink: (s) => shrinkString(s),
    };
  },

  ipv4(): Arbitrary<string> {
    return {
      generate: (rng) => {
        // Avoid loopback (127.x), 0.0.0.0, and RFC 5737 doc ranges (192.0.2, 198.51.100, 203.0.113)
        const first = rng.pick([10, 11, 45, 52, 88, 100, 142, 172, 192, 204]);
        const second = first === 192 ? 168 : rng.int(1, 254);
        return `${first}.${second}.${rng.int(0, 255)}.${rng.int(1, 254)}`;
      },
    };
  },

  ipv6(): Arbitrary<string> {
    return {
      generate: (rng) => {
        const hex = () => rng.int(1, 0xfffe).toString(16);
        return rng.bool(0.5)
          ? `fd12:${hex()}:${hex()}:${hex()}::${hex()}`
          : `2606:${hex()}:${hex()}:${hex()}:${hex()}:${hex()}:${hex()}:${hex()}`;
      },
    };
  },

  hostname(): Arbitrary<string> {
    return {
      generate: (rng) => {
        const labels = rng.int(2, 4);
        const parts: string[] = [];
        const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
        for (let i = 0; i < labels; i++) {
          const len = rng.int(2, 8);
          let label = chars[rng.int(0, 25)]!;
          for (let j = 1; j < len; j++) label += chars[rng.int(0, chars.length - 1)]!;
          parts.push(label);
        }
        return parts.join(".");
      },
    };
  },

  array<T>(elem: Arbitrary<T>, minLen = 0, maxLen = 16): Arbitrary<T[]> {
    return {
      generate: (rng, size) => {
        const cap = Math.min(maxLen, Math.max(minLen, size));
        const len = rng.int(minLen, cap);
        const out: T[] = [];
        for (let i = 0; i < len; i++) out.push(elem.generate(rng, size));
        return out;
      },
      shrink: (items) => shrinkArray(items, elem.shrink),
    };
  },

  oneOf<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
    return {
      generate: (rng, size) => rng.pick(arbs).generate(rng, size),
    };
  },

  map<A, B>(source: Arbitrary<A>, fn: (value: A) => B): Arbitrary<B> {
    return {
      generate: (rng, size) => fn(source.generate(rng, size)),
    };
  },

  tuple<T extends readonly Arbitrary<unknown>[]>(
    ...arbs: T
  ): Arbitrary<{ [K in keyof T]: T[K] extends Arbitrary<infer V> ? V : never }> {
    return {
      generate: (rng, size) =>
        arbs.map((a) => a.generate(rng, size)) as unknown as {
          [K in keyof T]: T[K] extends Arbitrary<infer V> ? V : never;
        },
    };
  },

  record<S extends Record<string, Arbitrary<unknown>>>(
    shape: S,
  ): Arbitrary<{ [K in keyof S]: S[K] extends Arbitrary<infer V> ? V : never }> {
    const entries = Object.entries(shape);
    return {
      generate: (rng, size) => {
        const out: Record<string, unknown> = {};
        for (const [k, a] of entries) out[k] = a.generate(rng, size);
        return out as { [K in keyof S]: S[K] extends Arbitrary<infer V> ? V : never };
      },
    };
  },
};

export interface PropertyOptions {
  runs?: number;
  seed?: number;
  maxShrinks?: number;
}

/**
 * Checks that `predicate(value)` holds (does not throw and does not return `false`)
 * across `runs` deterministic pseudorandom samples, shrinking any failure to a
 * minimal counterexample.
 */
export function forAll<T>(
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => void | boolean,
  options: PropertyOptions = {},
): void {
  const runs = options.runs ?? 120;
  const seed = options.seed ?? 0x51a7_c0de;
  const maxShrinks = options.maxShrinks ?? 60;
  const rng = createPrng(seed);

  const check = (value: T): Error | null => {
    try {
      const result = predicate(value);
      if (result === false) return new Error("Property returned false");
      return null;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  };

  for (let i = 0; i < runs; i++) {
    const size = Math.min(64, 4 + Math.floor((i * 60) / Math.max(1, runs)));
    const sample = arbitrary.generate(rng, size);
    let failure = check(sample);
    if (!failure) continue;

    let best = sample;
    let shrinks = 0;
    while (arbitrary.shrink && shrinks < maxShrinks) {
      let improved = false;
      for (const candidate of arbitrary.shrink(best)) {
        const nextFailure = check(candidate);
        if (nextFailure) {
          best = candidate;
          failure = nextFailure;
          shrinks++;
          improved = true;
          break;
        }
      }
      if (!improved) break;
    }

    const formatted = JSON.stringify(best, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
    throw new Error(
      `Property failed after ${i + 1} run(s) [seed=0x${seed.toString(16)}, shrinks=${shrinks}]\n` +
        `Counterexample: ${formatted}\n` +
        `Cause: ${failure.message}`,
      { cause: failure },
    );
  }
}

/** Async variant of `forAll` for store/IPC/async state-machine properties. */
export async function forAllAsync<T>(
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => Promise<void | boolean>,
  options: PropertyOptions = {},
): Promise<void> {
  const runs = options.runs ?? 60;
  const seed = options.seed ?? 0x51a7_c0de;
  const rng = createPrng(seed);

  for (let i = 0; i < runs; i++) {
    const size = Math.min(48, 4 + Math.floor((i * 44) / Math.max(1, runs)));
    const sample = arbitrary.generate(rng, size);
    try {
      const result = await predicate(sample);
      if (result === false) throw new Error("Property returned false");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const formatted = JSON.stringify(sample);
      throw new Error(
        `Async property failed after ${i + 1} run(s) [seed=0x${seed.toString(16)}]\n` +
          `Counterexample: ${formatted}\n` +
          `Cause: ${message}`,
        { cause: err },
      );
    }
  }
}
