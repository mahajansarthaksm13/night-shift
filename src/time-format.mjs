const LABEL_LOCALES = ["en-US", "en-IN", "en-GB", "en-AU", "en-CA"];

/** A zone name that is only an offset ("GMT+5:30"), not an abbreviation people say ("IST"). */
function isOffsetName(name) {
  if (!name.startsWith("GMT") && !name.startsWith("UTC")) return false;
  return name.length === 3 || name[3] === "+" || name[3] === "-";
}

function zoneName(date, timeZone, locale) {
  const parts = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "short" }).formatToParts(date);
  return parts.find((part) => part.type === "timeZoneName")?.value ?? timeZone;
}

/**
 * The short name of `timeZone` at `date`, preferring an abbreviation such as "IST" or "EST": English
 * locales differ in which zones they abbreviate, so each is tried before falling back to "GMT+5:30".
 */
export function zoneLabel(date, timeZone, locale) {
  const locales = [...new Set([locale, ...LABEL_LOCALES].filter(Boolean))];
  for (const candidate of locales) {
    const name = zoneName(date, timeZone, candidate);
    if (!isOffsetName(name)) return name;
  }
  return zoneName(date, timeZone, locales[0]);
}

export const systemTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Formats ISO timestamps for people in `timeZone`: "1:51 PM IST", "Sat, Dec 19, 1:51 PM IST". */
export function createTimeFormat({ timeZone = systemTimeZone(), locale } = {}) {
  const clock = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hour12: true });
  const day = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", day: "numeric", month: "short" });
  const parse = (iso) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? undefined : date;
  };
  return {
    timeZone,
    /** A key that changes when the local calendar day does. */
    day(iso) {
      const date = parse(iso);
      return date ? day.format(date) : String(iso ?? "");
    },
    time(iso) {
      const date = parse(iso);
      return date ? `${clock.format(date)} ${zoneLabel(date, timeZone, locale)}` : String(iso ?? "");
    },
    dateTime(iso) {
      const date = parse(iso);
      return date ? `${day.format(date)}, ${clock.format(date)} ${zoneLabel(date, timeZone, locale)}` : String(iso ?? "");
    }
  };
}

/** "51 s", "4 min 07 s", "1 h 05 min". */
export function formatSeconds(ms) {
  const seconds = Math.max(0, Math.round((ms ?? 0) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${String(seconds % 60).padStart(2, "0")} s`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}
