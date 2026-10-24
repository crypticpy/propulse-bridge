/**
 * Reading a number an upstream feed sent (#2152, from #2151's EISN parser).
 *
 * `Number(null)`, `Number("")` and `Number("  ")` are all 0, so a blank or
 * null upstream value read through `Number` becomes a real-looking reading
 * (a Kyoto Dst of 0 nT is a quiet field, not a missing one). Nothing here
 * calls `Number` on a token until the token has matched its field's
 * grammar, and a refused value is a named problem the caller stores as
 * absent, never 0.
 */

import {
  storageProblem,
  type StorageColumn,
  type StorageProblem,
} from "./columnStorage.js";

export type UpstreamNumberProblem =
  /** The key is absent, or a text row ran out of columns. */
  | "missing_field"
  /** JSON `null`. */
  | "null_value"
  /** An empty or whitespace-only token. */
  | "blank_field"
  /** A JSON value of a type the feed has never been recorded sending. */
  | "unexpected_type"
  /** A sign the grammar does not allow. */
  | "signed"
  /** "-0", "-0.0", or a negative JSON number that underflowed to -0. */
  | "negative_zero"
  | "not_a_number"
  | "not_an_integer"
  /** More whole digits than the grammar allows, or past a safe number. */
  | "too_large"
  | "too_precise"
  /** Outside the field's documented bound. */
  | "out_of_range"
  /** Zero or negative where only a positive magnitude is physical. */
  | "not_positive"
  /** A value its Postgres column cannot hold (#2152 round 1). */
  | StorageProblem;

export type UpstreamNumber =
  { readonly value: number } | { readonly problem: UpstreamNumberProblem };

/**
 * One field's token grammar: ASCII digits, an optional point and fraction
 * for a decimal field, and for a signed field an optional leading "-". No
 * "+", exponent, hex, `Infinity`, unicode digit or embedded space ever
 * matches. Leading zeros count toward `digits`.
 */
export interface TokenGrammar {
  /** Whole digits allowed. */
  readonly digits: number;
  /** Fraction digits allowed; 0 makes the field an integer. */
  readonly fraction: number;
  /** Whether a leading "-" is allowed. A negative zero never is. */
  readonly signed: boolean;
}

const patterns = new WeakMap<TokenGrammar, RegExp>();

/** The anchored pattern for `grammar`. */
export function tokenPattern(grammar: TokenGrammar): RegExp {
  const cached = patterns.get(grammar);
  if (cached !== undefined) return cached;
  // The lookahead needs a non-zero digit after the "-", so "-0", "-00" and
  // "-0.0" never match: a negative zero is not a reading.
  const sign = grammar.signed ? "(?:-(?=[0-9.]*[1-9]))?" : "";
  const pattern = new RegExp(
    `^${sign}[0-9]{1,${grammar.digits}}` +
      (grammar.fraction > 0 ? `(?:\\.[0-9]{1,${grammar.fraction}})?$` : "$"),
  );
  patterns.set(grammar, pattern);
  return pattern;
}

/**
 * Why `raw` fails `grammar`. This only names the problem; the pattern alone
 * decides what is accepted.
 */
export function tokenProblem(
  raw: string,
  grammar: TokenGrammar,
): UpstreamNumberProblem {
  if (raw.trim() === "") return "blank_field";
  if (grammar.signed ? /\+/.test(raw) : /[+-]/.test(raw)) return "signed";
  const shape = /^(-?)([0-9]+)(?:\.([0-9]+))?$/.exec(raw);
  if (shape == null) return "not_a_number";
  const [, minus, whole, fraction] = shape;
  if (fraction !== undefined && grammar.fraction === 0) {
    return "not_an_integer";
  }
  if (whole.length > grammar.digits) return "too_large";
  if ((fraction?.length ?? 0) > grammar.fraction) return "too_precise";
  if (minus === "-") return "negative_zero";
  return "not_a_number";
}

/**
 * A spot frequency in kHz as the text feeds send it: DXHeat, HamQTH and the
 * RBN telnet relay. In the recordings of 2026-10-01
 * (src/collectors/__fixtures__) every frequency is kHz with one decimal, up
 * to 8 whole digits (10 GHz). Up to 3 fraction digits leaves room for a
 * cluster that spots to the hertz.
 */
export const SPOT_FREQUENCY_KHZ_GRAMMAR: TokenGrammar = {
  digits: 8,
  fraction: 3,
  signed: false,
};

/** Inclusive bounds a field's documentation gives it. */
export interface NumberBounds {
  readonly min?: number;
  readonly max?: number;
}

function bounded(value: number, bounds: NumberBounds): UpstreamNumber {
  if (
    (bounds.min !== undefined && value < bounds.min) ||
    (bounds.max !== undefined && value > bounds.max)
  ) {
    return { problem: "out_of_range" };
  }
  return { value };
}

/** A text token, checked against `grammar` before it is converted. */
export function readToken(
  raw: string,
  grammar: TokenGrammar,
  bounds: NumberBounds = {},
): UpstreamNumber {
  if (!tokenPattern(grammar).test(raw)) {
    return { problem: tokenProblem(raw, grammar) };
  }
  // A backstop only: the grammar admits no token these refuse.
  const value = Number(raw);
  const integer = grammar.fraction === 0;
  if (integer ? !Number.isSafeInteger(value) : !Number.isFinite(value)) {
    return { problem: "too_large" };
  }
  return bounded(value, bounds);
}

export interface JsonNumberRule extends NumberBounds {
  /**
   * The Postgres type of the column the value is stored in, from
   * `supabase/migrations/`. A value the column cannot hold is refused here,
   * so it is absent on its own instead of failing the whole row.
   */
  readonly column: StorageColumn;
  /**
   * How a JSON negative zero is read. By default it is refused: a feed that
   * never rounds a signed value has no reason to send "-0", and a negative
   * token that underflows ("-1e-400") parses to the same -0. "zero" reads it
   * as 0, only for a field a recording shows sending -0.0 as a rounded
   * reading; it accepts an underflowing negative token as 0 too, because
   * after JSON.parse the two are the same value.
   */
  readonly negativeZero?: "refuse" | "zero";
  /** The value must be a whole number. */
  readonly integer?: boolean;
  /** Only a value above 0 is physical. */
  readonly positive?: boolean;
  /**
   * The grammar of the text token, for a field the feed has been recorded
   * sending as a JSON string. Without it a string is `unexpected_type`
   * (blank strings are still named `blank_field`).
   */
  readonly token?: TokenGrammar;
}

/**
 * A value from a parsed JSON payload. A JSON number arrives already parsed,
 * so its value is checked rather than its spelling: it must be finite, meet
 * `rule` and fit `rule.column`, and a field with a `token` grammar also
 * holds a number to that grammar's sign, integer and digit limits. A
 * negative zero is refused unless `rule.negativeZero` is "zero"; a positive
 * token that underflows to 0 cannot be told from "0" once parsed.
 */
export function readJsonNumber(
  value: unknown,
  rule: JsonNumberRule,
): UpstreamNumber {
  if (value === undefined) return { problem: "missing_field" };
  if (value === null) return { problem: "null_value" };
  let read: UpstreamNumber;
  if (typeof value === "string") {
    if (rule.token === undefined) {
      return {
        problem: value.trim() === "" ? "blank_field" : "unexpected_type",
      };
    }
    read = readToken(value, rule.token);
  } else if (typeof value === "number") {
    read = jsonNumber(value, rule);
  } else {
    return { problem: "unexpected_type" };
  }
  if ("problem" in read) return read;
  if (rule.integer && !Number.isInteger(read.value)) {
    return { problem: "not_an_integer" };
  }
  if (rule.positive && !(read.value > 0)) return { problem: "not_positive" };
  const inBounds = bounded(read.value, rule);
  if ("problem" in inBounds) return inBounds;
  const unstorable = storageProblem(inBounds.value, rule.column);
  return unstorable === null ? inBounds : { problem: unstorable };
}

function jsonNumber(value: number, rule: JsonNumberRule): UpstreamNumber {
  // JSON.parse turns a token past the double range into Infinity.
  if (!Number.isFinite(value)) return { problem: "too_large" };
  // Every field, with or without a token grammar: "-0", "-0.0" and a
  // negative token that underflowed all parse to -0, and JSON.stringify
  // would send it on as 0.
  if (Object.is(value, -0)) {
    if (rule.negativeZero !== "zero") return { problem: "negative_zero" };
    value = 0;
  }
  const grammar = rule.token;
  if (grammar === undefined) return { value };
  if (value < 0 && !grammar.signed) return { problem: "signed" };
  if (grammar.fraction === 0 && !Number.isInteger(value)) {
    return { problem: "not_an_integer" };
  }
  if (Math.abs(value) >= 10 ** grammar.digits) return { problem: "too_large" };
  return { value };
}
