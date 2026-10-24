/**
 * Calendar-checked UTC times, the one place an upstream or stored time
 * string becomes an instant (#2152 round 4).
 *
 * `Date.parse` and `Date.UTC` roll an impossible field over: 2026-09-31 is
 * 1 October, 2026-02-29 is 1 March, 24:00 is midnight of the next day. A
 * row stamped that way was read as a real, newer reading. Here every field
 * is matched as a whole and must come back unchanged from `Date.UTC`, so a
 * time that does not exist is refused (null), never moved to another one.
 *
 * Imported by the collector and, by relative path, by the API and the app
 * readers that parse the same feeds' times; it has no imports of its own.
 */

/**
 * The instant the UTC fields name, in ms, or null when any field does not
 * survive the round trip (2026-09-31, 24:00, 09:60, a leap second).
 * `month` is 1-12.
 */
export function utcInstant(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): number | null {
  const date = new Date(
    Date.UTC(year, month - 1, day, hour, minute, second, millisecond),
  );
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== millisecond
  ) {
    return null;
  }
  return date.getTime();
}

// ISO 8601 as the feeds and Postgres write it: a date, or a date and a time
// to the second ("T" or one space between), an optional fraction, and an
// optional zone, "Z" or a +/-HH[:MM] offset. No zone is UTC: every feed read
// with it documents UTC (SWPC's time_tag, Kyoto's Dst table). A date alone
// is its midnight. Nothing else is guessed: Date.parse would read
// "2025-11-07 13:00:00" in the machine's own zone.
const UTC_TIMESTAMP =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}(?::?[0-9]{2})?)?)?$/;

/**
 * The instant `text` names, in ms, or null when it is not a string in the
 * grammar above or names a time that does not exist. A fraction past the
 * millisecond is truncated, as `Date.parse` does.
 */
export function parseUtcTimestamp(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const match = UTC_TIMESTAMP.exec(text);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const local = utcInstant(
    Number(year),
    Number(month),
    Number(day),
    hour === undefined ? 0 : Number(hour),
    minute === undefined ? 0 : Number(minute),
    second === undefined ? 0 : Number(second),
    fraction === undefined ? 0 : Number(fraction.slice(0, 3).padEnd(3, "0")),
  );
  if (local === null) return null;
  const offset = zoneOffsetMs(zone);
  return offset === null ? null : local - offset;
}

/** A zone's offset from UTC in ms, or null for an offset that is not one. */
function zoneOffsetMs(zone: string | undefined): number | null {
  if (zone === undefined || zone === "Z") return 0;
  const digits = zone.slice(1).replace(":", "");
  const hours = Number(digits.slice(0, 2));
  const minutes = digits.length > 2 ? Number(digits.slice(2)) : 0;
  if (hours > 23 || minutes > 59) return null;
  const sign = zone.startsWith("-") ? -1 : 1;
  return sign * (hours * 60 + minutes) * 60_000;
}
