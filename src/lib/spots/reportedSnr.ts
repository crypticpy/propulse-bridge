/**
 * Reading an SNR a spot feed reported (#2152 round 2), for the app and the
 * edge functions. The collector has its own reader
 * (collector/src/lib/upstreamNumber.ts); this is the same rule for the
 * readers outside it. No imports, so `api/` can import it relatively.
 *
 * Every feed read here reports SNR as a whole number of dB: PSKReporter's
 * `sNR` attribute as a signed integer token ("-11", "9"; recording
 * src/lib/api/__fixtures__/pskreporter_query_KM3T_rronly_2026-10-01T105552Z
 * .excerpt.xml), HamQTH's RBN `lsn` values as JSON integers (recording
 * hamqth_rbn_data_age900_2026-10-01T105517Z.excerpt.json). `parseInt`
 * read "12garbage" as 12 and `Number` read "1e1" as 10 and "0x10" as 16,
 * so a token is read only when it matches the whole grammar.
 */

/**
 * Up to three digits with an optional leading "-". The lookahead needs a
 * non-zero digit after the "-", so "-0" and "-00" never match: a negative
 * zero is not a reading.
 */
const SNR_TOKEN = /^(?:-(?=[0-9]*[1-9]))?[0-9]{1,3}$/;

/**
 * An SNR sent as a text token (an XML attribute), in dB, or null when it is
 * absent or does not match the whole grammar.
 */
export function readSnrToken(token: unknown): number | null {
  return typeof token === "string" && SNR_TOKEN.test(token)
    ? Number(token)
    : null;
}

/**
 * An SNR sent as a JSON number, in dB, or null. A JSON string, null or any
 * other type is refused: the feeds read here have only been recorded
 * sending a number. A negative zero ("-0", or a token that underflowed)
 * is refused like the "-0" token.
 */
export function readSnrJson(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    !Object.is(value, -0) &&
    Math.abs(value) < 1000
    ? value
    : null;
}
