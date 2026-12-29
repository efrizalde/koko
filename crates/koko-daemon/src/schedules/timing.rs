//! When a schedule runs next (#297): the presets and a five-field cron line, read in the schedule's time zone.
//!
//! * `once`, `every_hours` and `after_finish` are instants: elapsed time, unaffected by daylight saving.
//!   `after_finish` (#299) counts from the previous run's end, which the scheduler supplies as `after`;
//!   only its first due time (from creation or resume) and its preview come from here.
//! * `daily`, `weekly` and `cron` are wall-clock rules. A time that a spring-forward gap skips runs at the first
//!   moment after the gap (02:30 → 03:30); a time that a fall-back fold repeats runs once, at its first occurrence.
//!
//! The cron line is the classic one: minute, hour, day of month, month, day of week. Fields take `*`, numbers,
//! ranges `a-b`, steps `*/n` and `a-b/n`, lists `a,b`, month names `jan`…`dec` and weekday names `sun`…`sat`
//! (`7` is Sunday too). When both day fields are restricted a day matches either, as in Vixie cron.

use chrono::{DateTime, Utc};
use jiff::Timestamp;
use jiff::civil::{Date, Time};
use jiff::tz::TimeZone;
use koko_protocol::ScheduleTiming;

/// The longest a wall-clock search looks ahead: long enough for 29 February on a given weekday.
const SEARCH_DAYS: i32 = 366 * 29;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CronSpec {
    minutes: u64,
    hours: u32,
    /// Bit `d` for day of month `d` (1–31).
    days: u32,
    /// Bit `m` for month `m` (1–12).
    months: u16,
    /// Bit `w` for weekday `w`, 0 is Sunday.
    weekdays: u8,
    /// The field started with `*` (`*` itself, or a step such as `*/2`).
    days_star: bool,
    weekdays_star: bool,
}

impl CronSpec {
    pub fn parse(line: &str) -> Result<Self, String> {
        let line = line.trim();
        let expanded = match line.to_ascii_lowercase().as_str() {
            "@hourly" => "0 * * * *".to_string(),
            "@daily" | "@midnight" => "0 0 * * *".to_string(),
            "@weekly" => "0 0 * * 0".to_string(),
            "@monthly" => "0 0 1 * *".to_string(),
            "@yearly" | "@annually" => "0 0 1 1 *".to_string(),
            _ => line.to_string(),
        };
        let fields: Vec<&str> = expanded.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(format!("A cron line has 5 fields (minute, hour, day, month, weekday); this one has {}.", fields.len()));
        }
        let minutes = field(fields[0], "Minute", 0, 59, &[])?;
        let hours = field(fields[1], "Hour", 0, 23, &[])?;
        let days = field(fields[2], "Day of month", 1, 31, &[])?;
        let months = field(fields[3], "Month", 1, 12, &MONTHS)?;
        let mut weekdays = field(fields[4], "Weekday", 0, 7, &WEEKDAYS)?;
        if weekdays & (1 << 7) != 0 {
            weekdays = (weekdays & !(1 << 7)) | 1;
        }
        let spec = CronSpec {
            minutes,
            hours: hours as u32,
            days: days as u32,
            months: months as u16,
            weekdays: weekdays as u8,
            days_star: fields[2].starts_with('*'),
            weekdays_star: fields[4].starts_with('*'),
        };
        // A day of month no chosen month has (31 in a 30-day-only list, 30 February) never comes.
        if spec.weekdays_star
            && !(1..=12).any(|month| spec.months & (1 << month) != 0 && (1..=month_days(month)).any(|day| spec.days & (1 << day) != 0))
        {
            return Err("That day never comes in the chosen months.".into());
        }
        Ok(spec)
    }

    fn at(time: Time, weekdays: u8) -> Self {
        CronSpec {
            minutes: 1 << time.minute(),
            hours: 1 << time.hour(),
            days: u32::MAX,
            months: u16::MAX,
            weekdays,
            days_star: true,
            weekdays_star: weekdays == 0x7f,
        }
    }

    fn day_matches(&self, date: Date) -> bool {
        if self.months & (1 << date.month()) == 0 {
            return false;
        }
        let day = self.days & (1 << date.day()) != 0;
        let weekday = self.weekdays & (1 << date.weekday().to_sunday_zero_offset()) != 0;
        // A field that starts with `*` still restricts to its own values: `*/2` is every
        // second day, not every day. Only when neither field starts with `*` does either
        // match on its own, as in Vixie cron.
        if self.days_star || self.weekdays_star { day && weekday } else { day || weekday }
    }

    /// The first matching moment strictly after `after`.
    fn next_after(&self, tz: &TimeZone, after: Timestamp) -> Option<Timestamp> {
        let start = after.to_zoned(tz.clone()).date();
        let mut date = start.yesterday().ok()?;
        for _ in 0..SEARCH_DAYS {
            if self.day_matches(date) {
                for hour in 0..24i8 {
                    if self.hours & (1 << hour) == 0 {
                        continue;
                    }
                    for minute in 0..60i8 {
                        if self.minutes & (1 << minute) == 0 {
                            continue;
                        }
                        let civil = date.at(hour, minute, 0, 0);
                        // Compatible: a gap moves forward by its length, a fold takes the earlier time.
                        let Ok(zoned) = tz.to_zoned(civil) else { continue };
                        if zoned.timestamp() > after {
                            return Some(zoned.timestamp());
                        }
                    }
                }
            }
            date = date.tomorrow().ok()?;
        }
        None
    }
}

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

fn month_days(month: i8) -> i8 {
    match month {
        2 => 29,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// One cron field as a bit set of its values.
fn field(text: &str, label: &str, min: u32, max: u32, names: &[&str]) -> Result<u64, String> {
    let value = |part: &str| -> Result<u32, String> {
        let lower = part.to_ascii_lowercase();
        if let Some(index) = names.iter().position(|name| *name == lower) {
            // Months are 1-based, weekdays 0-based.
            return Ok(index as u32 + min);
        }
        let number: u32 = part.parse().map_err(|_| format!("{label} has “{part}”, which isn't a number."))?;
        if number < min || number > max {
            return Err(format!("{label} must be {min}–{max}; {number} is out of range."));
        }
        Ok(number)
    };
    let mut bits = 0u64;
    for item in text.split(',') {
        if item.is_empty() {
            return Err(format!("{label} has an empty item in its list."));
        }
        let (range, step) = match item.split_once('/') {
            Some((range, step)) => {
                let step: u32 = step.parse().map_err(|_| format!("{label} has the step “{step}”, which isn't a number."))?;
                if step == 0 {
                    return Err(format!("{label} can't step by 0."));
                }
                (range, step)
            }
            None => (item, 1),
        };
        let (low, high) = if range == "*" {
            (min, max)
        } else if let Some((low, high)) = range.split_once('-') {
            let (low, high) = (value(low)?, value(high)?);
            if low > high {
                return Err(format!("{label} has the range {low}–{high}, which runs backwards."));
            }
            (low, high)
        } else {
            let start = value(range)?;
            // `5/15` means from 5 to the end, every 15.
            (start, if item.contains('/') { max } else { start })
        };
        let mut v = low;
        loop {
            bits |= 1 << v;
            // A step near u32::MAX would wrap past the end of the range and
            // add values below the start, so stop when it cannot advance.
            let Some(next) = v.checked_add(step).filter(|next| *next <= high) else { break };
            v = next;
        }
    }
    Ok(bits)
}

/// `HH:MM`, 24-hour.
pub fn parse_time(text: &str) -> Result<Time, String> {
    let invalid = || format!("“{text}” isn't a time. Use 24-hour HH:MM, such as 09:30.");
    let (hour, minute) = text.trim().split_once(':').ok_or_else(invalid)?;
    let (hour, minute): (i8, i8) = (hour.parse().map_err(|_| invalid())?, minute.parse().map_err(|_| invalid())?);
    if !(0..24).contains(&hour) || !(0..60).contains(&minute) {
        return Err(invalid());
    }
    Time::new(hour, minute, 0, 0).map_err(|_| invalid())
}

/// The zone a schedule's wall-clock rules are read in. Empty means this machine's.
pub fn zone(name: &str) -> Result<TimeZone, String> {
    if name.trim().is_empty() {
        return Ok(TimeZone::system());
    }
    TimeZone::get(name.trim()).map_err(|_| format!("“{name}” isn't a time zone this machine knows."))
}

/// This machine's IANA zone name, for new schedules; `UTC` when the system doesn't name one.
pub fn local_zone_name() -> String {
    TimeZone::system().iana_name().unwrap_or("UTC").to_string()
}

fn to_jiff(at: DateTime<Utc>) -> Timestamp {
    Timestamp::from_millisecond(at.timestamp_millis()).unwrap_or(Timestamp::MIN)
}

fn from_jiff(at: Timestamp) -> Option<DateTime<Utc>> {
    DateTime::from_timestamp_millis(at.as_millisecond())
}

/// Check a timing without computing anything.
pub fn validate(timing: &ScheduleTiming) -> Result<(), String> {
    match timing {
        ScheduleTiming::Once { .. } => Ok(()),
        ScheduleTiming::EveryHours { hours, .. } => {
            if *hours == 0 || *hours > 24 * 366 {
                return Err("Pick between 1 hour and 366 days.".into());
            }
            Ok(())
        }
        ScheduleTiming::AfterFinish { minutes } => {
            if *minutes == 0 || *minutes > 24 * 60 * 366 {
                return Err("Pick between 1 minute and 366 days after the previous run finishes.".into());
            }
            Ok(())
        }
        ScheduleTiming::Daily { time } => parse_time(time).map(|_| ()),
        ScheduleTiming::Weekly { days, time } => {
            if days.is_empty() {
                return Err("Choose at least one day.".into());
            }
            if days.iter().any(|day| *day > 6) {
                return Err("Weekdays are 0 (Sunday) to 6 (Saturday).".into());
            }
            parse_time(time).map(|_| ())
        }
        ScheduleTiming::Cron { expr } => CronSpec::parse(expr).map(|_| ()),
    }
}

/// The first due time strictly after `after`, or `None` when there is none (a one-time schedule that passed).
pub fn next_after(timing: &ScheduleTiming, tz: &TimeZone, after: DateTime<Utc>) -> Result<Option<DateTime<Utc>>, String> {
    validate(timing)?;
    Ok(match timing {
        ScheduleTiming::Once { at } => (*at > after).then_some(*at),
        ScheduleTiming::EveryHours { hours, from } => {
            let step = chrono::Duration::hours(i64::from(*hours));
            if *from > after {
                Some(*from)
            } else {
                let elapsed = (after - *from).num_milliseconds();
                let k = elapsed / step.num_milliseconds() + 1;
                Some(*from + step * (k as i32))
            }
        }
        ScheduleTiming::AfterFinish { minutes } => Some(after + chrono::Duration::minutes(i64::from(*minutes))),
        ScheduleTiming::Daily { time } => CronSpec::at(parse_time(time)?, 0x7f).next_after(tz, to_jiff(after)).and_then(from_jiff),
        ScheduleTiming::Weekly { days, time } => {
            let mask = days.iter().fold(0u8, |mask, day| mask | (1 << day));
            CronSpec::at(parse_time(time)?, mask).next_after(tz, to_jiff(after)).and_then(from_jiff)
        }
        ScheduleTiming::Cron { expr } => CronSpec::parse(expr)?.next_after(tz, to_jiff(after)).and_then(from_jiff),
    })
}

/// How far past the timing's own next due time a stored one may sit before it
/// counts as written under a clock that was ahead. A smaller gap self-heals at
/// the next firing, which recomputes from the corrected clock.
const CLOCK_AHEAD_GRACE: chrono::Duration = chrono::Duration::hours(1);

/// The due time that replaces a stored one no clock reading the timing now
/// would produce: it sits more than [`CLOCK_AHEAD_GRACE`] past the first due
/// time after `now`, so an occurrence would be skipped and the schedule would
/// stay silent until the stored time, as after the machine clock was briefly
/// ahead and then corrected. `None` keeps the stored time. A one-time
/// schedule keeps its picked time however far out it is, and a
/// finish-relative one is pulled back to one interval from now, the longest
/// it can ever legitimately wait.
pub fn recalculated_next(
    timing: &ScheduleTiming,
    tz: &TimeZone,
    stored: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, String> {
    if stored <= now {
        return Ok(None);
    }
    let expected = match timing {
        ScheduleTiming::Once { .. } => return Ok(None),
        ScheduleTiming::AfterFinish { minutes } => now + chrono::Duration::minutes(i64::from(*minutes)),
        _ => match next_after(timing, tz, now)? {
            Some(next) => next,
            None => return Ok(None),
        },
    };
    Ok((stored > expected + CLOCK_AHEAD_GRACE).then_some(expected))
}

/// The next `count` due times after `after`.
pub fn upcoming(timing: &ScheduleTiming, tz: &TimeZone, after: DateTime<Utc>, count: usize) -> Result<Vec<DateTime<Utc>>, String> {
    // A finish-relative interval has no second due time until the first run ends: preview only that one (#299).
    if timing.after_finish_minutes().is_some() {
        return Ok(next_after(timing, tz, after)?.into_iter().collect());
    }
    let mut times = Vec::with_capacity(count);
    let mut cursor = after;
    while times.len() < count {
        let Some(next) = next_after(timing, tz, cursor)? else { break };
        times.push(next);
        cursor = next;
    }
    Ok(times)
}

/// The due times from `due` up to `now` that one late run stands for, and the first due time after `now`.
/// Counting stops at `cap`, so a minute-by-minute schedule that missed a month stays cheap.
pub fn catch_up(
    timing: &ScheduleTiming,
    tz: &TimeZone,
    due: DateTime<Utc>,
    now: DateTime<Utc>,
    cap: u32,
) -> Result<(u32, Option<DateTime<Utc>>), String> {
    // A finish-relative interval missed at most the one due time it had: there is no fixed grid of later
    // due times to coalesce, and its next due time waits for the run that stands for it to finish (#299).
    if timing.after_finish_minutes().is_some() {
        validate(timing)?;
        return Ok((1, None));
    }
    let mut missed = 1u32;
    let mut cursor = due;
    loop {
        let next = next_after(timing, tz, cursor)?;
        match next {
            Some(next) if next <= now => {
                if missed >= cap {
                    // Jump straight past `now`; the count is only a floor from here.
                    return Ok((missed, next_after(timing, tz, now)?));
                }
                missed += 1;
                cursor = next;
            }
            other => return Ok((missed, other)),
        }
    }
}

#[cfg(test)]
#[path = "timing_tests.rs"]
mod tests;
