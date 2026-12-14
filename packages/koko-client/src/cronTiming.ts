// Reading a cron line that names only days and a time of day (#238), shared
// by both clients so a schedule timing reads the same in words everywhere:
// "30 8 * * 1-5" is weekdays at 08:30, "30 18 * * 1,5" is Monday and Friday
// at 18:30. Anything richer (steps, several times a day, a day-of-month or
// month constraint) returns null and keeps the caller's fallback wording
// instead of being promised in words it may not match.

/** A cron line reduced to the days it runs and its one time of day. Days are 0 (Sunday) to 6 (Saturday), sorted; time is "HH:MM". */
export interface DayAndTimeCron {
  days: number[];
  time: string;
}

const WEEKDAY_NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

/** A field that is one plain number in range, or null. Lists, ranges and steps are not one time of day. */
function singleNumber(field: string, max: number): number | null {
  if (!/^\d+$/.test(field)) return null;
  const value = Number(field);
  return value <= max ? value : null;
}

/** One weekday as written, 0 to 7 (7 is Sunday too) or a three-letter name, or null. */
function weekdayValue(token: string): number | null {
  const named = WEEKDAY_NAMES[token.toLowerCase()];
  if (named !== undefined) return named;
  return singleNumber(token, 7);
}

/** The weekday field as a sorted day set: "*", a list, a range, or a mix of those. Steps stay unread. */
function weekdays(field: string): number[] | null {
  if (field === "*") return [0, 1, 2, 3, 4, 5, 6];
  const days = new Set<number>();
  for (const item of field.split(",")) {
    const range = item.split("-");
    if (range.length === 1) {
      const day = weekdayValue(item);
      if (day === null) return null;
      days.add(day % 7);
    } else if (range.length === 2) {
      const low = weekdayValue(range[0]!);
      const high = weekdayValue(range[1]!);
      if (low === null || high === null || low > high) return null;
      for (let day = low; day <= high; day++) days.add(day % 7);
    } else {
      return null;
    }
  }
  return days.size ? [...days].sort((a, b) => a - b) : null;
}

/**
 * The days and time of day a cron line names, when that is all it names:
 * one minute, one hour, every day of the month, every month, and a weekday
 * set. The "@daily", "@midnight" and "@weekly" aliases the daemon expands
 * read the same way. Null for every other shape.
 */
export function cronDayAndTime(expr: string): DayAndTimeCron | null {
  const line = expr.trim();
  switch (line.toLowerCase()) {
    case "@daily":
    case "@midnight":
      return { days: [0, 1, 2, 3, 4, 5, 6], time: "00:00" };
    case "@weekly":
      return { days: [0], time: "00:00" };
  }
  const fields = line.split(/\s+/);
  if (fields.length !== 5) return null;
  const minute = singleNumber(fields[0]!, 59);
  const hour = singleNumber(fields[1]!, 23);
  if (minute === null || hour === null || fields[2] !== "*" || fields[3] !== "*") return null;
  const days = weekdays(fields[4]!);
  if (!days) return null;
  const pad = (value: number) => String(value).padStart(2, "0");
  return { days, time: `${pad(hour)}:${pad(minute)}` };
}
