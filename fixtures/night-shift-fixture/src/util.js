import chalk from "chalk";
import createDebug from "debug";
import dayjs from "dayjs";
import escapeHtml from "escape-html";
import ms from "ms";
import qs from "qs";
import semver from "semver";
import { v4 as uuidv4, validate as uuidValidate, version as uuidVersion } from "uuid";
import isEmail from "validator/lib/isEmail.js";

const debug = createDebug("fixture:util");

/** A new request id, and whether a string is a v4 request id. */
export function newRequestId() {
  return uuidv4();
}

export function isRequestId(value) {
  return uuidValidate(value) && uuidVersion(value) === 4;
}

/** When a session started `duration` (like "2h") before `now`, as YYYY-MM-DD HH:mm. */
export function sessionStart(now, duration) {
  const millis = ms(duration);
  if (typeof millis !== "number") throw new Error(`not a duration: ${duration}`);
  return dayjs(now).subtract(millis, "millisecond").format("YYYY-MM-DD HH:mm");
}

/** Parses a query string with nested keys, such as "filter[tag]=a&filter[tag]=b&page=2". */
export function parseQuery(query) {
  const parsed = qs.parse(query, { ignoreQueryPrefix: true });
  debug("parsed query %o", parsed);
  return parsed;
}

export function buildQuery(params) {
  return qs.stringify(params, { encodeValuesOnly: true, arrayFormat: "brackets" });
}

/** Whether a client version satisfies the server's supported range. */
export function isSupportedClient(version, range = ">=2.1.0 <4.0.0") {
  const clean = semver.valid(semver.coerce(version));
  return clean !== null && semver.satisfies(clean, range);
}

/** A plain-text greeting that is safe to drop into HTML. */
export function greetingHtml(name) {
  return `<p>Hello, ${escapeHtml(name)}!</p>`;
}

export function isValidEmail(value) {
  return isEmail(String(value));
}

/** A highlighted label for terminal output; colour codes are stripped when colour is off. */
export function label(text) {
  return chalk.bold(`[${text}]`);
}
