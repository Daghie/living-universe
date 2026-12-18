"use strict";

// The three date atoms the 24.02 client added (nodegraph/common/atoms/getters/other.py
// GetCurrentDate 754 and GetSecondsUntilDate 756, conditions/compare.py CompareDates 755).
// The client runs them with `datetime.utcnow()` and dateutil's `parse`. dateutil takes
// free text; only its ISO 8601 forms (YYYY-MM-DD, with an optional time of day and
// UTC offset) are read here, and any other text is refused rather than guessed at.

const { graphError } = require("./nodeGraphCompiler");

const DATE_PATTERN = /^\s*(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?\s*$/i;

const ORDER_OPERATORS = Object.freeze({
  greaterThan: (a, b) => a > b,
  lessThan: (a, b) => a < b,
  greaterThanOrEqual: (a, b) => a >= b,
  lessThanOrEqual: (a, b) => a <= b,
});

// Python truthiness of a parameter value (None, 0, "" and empty containers are false;
// the text "0" is true).
function isPythonTruthy(value) {
  if (value === null || value === undefined || value === false || value === 0 || value === "") return false;
  if (typeof value === "number") return !Number.isNaN(value);
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function pad(value, width = 2) {
  return String(value).padStart(width, "0");
}

// `datetime.utcnow().strftime('%Y-%m-%d %H:%M:%S')`, or its date part.
function formatCurrentDate(nowMs, includeTime) {
  const now = new Date(nowMs);
  const date = `${pad(now.getUTCFullYear(), 4)}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
  return isPythonTruthy(includeTime)
    ? `${date} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`
    : date;
}

// A date as milliseconds since the epoch, with whether it carried a UTC offset (Python's
// aware and naive datetimes cannot be subtracted or ordered against each other). Text
// without an offset is UTC, as the client's `utcnow()` is.
function parseDate(value) {
  const text = value === null || value === undefined ? "None" : String(value);
  const match = DATE_PATTERN.exec(text);
  if (!match) throw graphError("NODEGRAPH_DATE_INVALID", text.slice(0, 64));
  const [year, month, day, hour = 0, minute = 0, second = 0] = match.slice(1, 7).map(part => Number(part || 0));
  const fraction = match[7] ? Number(`0.${match[7]}`) * 1000 : 0;
  const base = new Date(0);
  base.setUTCFullYear(year, month - 1, day);
  base.setUTCHours(hour, minute, second, 0);
  if (base.getUTCFullYear() !== year || base.getUTCMonth() !== month - 1 || base.getUTCDate() !== day
    || hour > 23 || minute > 59 || second > 59) throw graphError("NODEGRAPH_DATE_INVALID", text.slice(0, 64));
  let offsetMs = 0;
  let aware = false;
  if (match[8]) {
    aware = true;
    if (match[8].toUpperCase() !== "Z") {
      const digits = match[8].slice(1).replace(":", "");
      const offsetHours = Number(digits.slice(0, 2));
      const offsetMinutes = Number(digits.slice(2) || 0);
      if (offsetHours > 23 || offsetMinutes > 59) throw graphError("NODEGRAPH_DATE_INVALID", text.slice(0, 64));
      offsetMs = (offsetHours * 60 + offsetMinutes) * 60000 * (match[8][0] === "-" ? -1 : 1);
    }
  }
  return { ms: base.getTime() + fraction - offsetMs, aware };
}

// CompareDates.validate: `compare_values(parse(date_a), parse(date_b), operator)`. A text
// that is no date raises (the parse runs before compare_values' own try block). Inside it,
// an unknown operator, an ordering between an aware and a naive date, and `in`/`notIn`
// (a datetime is not iterable) all fail to False.
function compareDates(dateA, dateB, operator) {
  const a = parseDate(dateA);
  const b = parseDate(dateB);
  const name = isPythonTruthy(operator) ? operator : "equalTo";
  // The client is Python 2.7, where == and != between an aware and a naive datetime raise
  // TypeError (checked in its own python27.dll), so compare_values answers False for them too.
  if (a.aware !== b.aware) return false;
  if (name === "equalTo") return a.ms === b.ms;
  if (name === "notEqualTo") return a.ms !== b.ms;
  const order = Object.hasOwn(ORDER_OPERATORS, name) ? ORDER_OPERATORS[name] : null;
  return order !== null && order(a.ms, b.ms);
}

// GetSecondsUntilDate: `(parse(date) - utcnow()).total_seconds()`. A date with a UTC offset
// cannot be subtracted from the client's naive `utcnow()` and raises there.
function secondsUntilDate(date, nowMs) {
  const parsed = parseDate(date);
  if (parsed.aware) throw graphError("NODEGRAPH_DATE_TIMEZONE_UNSUPPORTED", String(date).slice(0, 64));
  return (parsed.ms - nowMs) / 1000;
}

module.exports = { isPythonTruthy, formatCurrentDate, parseDate, compareDates, secondsUntilDate };
