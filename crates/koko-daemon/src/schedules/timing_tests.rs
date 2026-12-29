use super::*;

fn utc(text: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc)
}

fn tz(name: &str) -> TimeZone {
    zone(name).unwrap()
}

fn next(timing: &ScheduleTiming, zone: &str, after: &str) -> Option<DateTime<Utc>> {
    next_after(timing, &tz(zone), utc(after)).unwrap()
}

fn daily(time: &str) -> ScheduleTiming {
    ScheduleTiming::Daily { time: time.into() }
}

fn cron(expr: &str) -> ScheduleTiming {
    ScheduleTiming::Cron { expr: expr.into() }
}

#[test]
fn once_runs_at_its_time_and_never_after() {
    let timing = ScheduleTiming::Once { at: utc("2026-12-01T09:00:00Z") };
    assert_eq!(next(&timing, "UTC", "2026-11-30T00:00:00Z"), Some(utc("2026-12-01T09:00:00Z")));
    assert_eq!(next(&timing, "UTC", "2026-12-01T09:00:00Z"), None, "a due time is never returned twice");
}

#[test]
fn every_hours_counts_elapsed_time_from_its_start_across_dst() {
    let timing = ScheduleTiming::EveryHours { hours: 6, from: utc("2026-03-07T12:00:00Z") };
    assert_eq!(next(&timing, "America/New_York", "2026-03-07T11:00:00Z"), Some(utc("2026-03-07T12:00:00Z")));
    assert_eq!(next(&timing, "America/New_York", "2026-03-07T12:00:00Z"), Some(utc("2026-03-07T18:00:00Z")));
    // New York springs forward on 8 March; six hours stay six hours.
    assert_eq!(next(&timing, "America/New_York", "2026-03-08T05:30:00Z"), Some(utc("2026-03-08T06:00:00Z")));
    assert_eq!(next(&timing, "America/New_York", "2026-03-08T06:00:00Z"), Some(utc("2026-03-08T12:00:00Z")));
}

#[test]
fn daily_keeps_its_wall_clock_time_across_dst_and_zones() {
    // 09:00 in Berlin is 08:00 UTC in winter and 07:00 UTC in summer (DST began 29 March 2026).
    assert_eq!(next(&daily("09:00"), "Europe/Berlin", "2026-03-28T10:00:00Z"), Some(utc("2026-03-29T07:00:00Z")));
    assert_eq!(next(&daily("09:00"), "Europe/Berlin", "2026-03-27T10:00:00Z"), Some(utc("2026-03-28T08:00:00Z")));
    // The same rule in another zone is another instant.
    assert_eq!(next(&daily("09:00"), "Asia/Jakarta", "2026-03-27T10:00:00Z"), Some(utc("2026-03-28T02:00:00Z")));
    // Earlier the same day.
    assert_eq!(next(&daily("09:00"), "UTC", "2026-03-27T08:59:00Z"), Some(utc("2026-03-27T09:00:00Z")));
}

#[test]
fn a_time_the_spring_gap_skips_runs_right_after_it_and_a_repeated_time_runs_once() {
    // New York, 8 March 2026: 02:00 → 03:00. 02:30 doesn't exist and runs at 03:30 EDT (07:30 UTC).
    assert_eq!(next(&daily("02:30"), "America/New_York", "2026-03-07T12:00:00Z"), Some(utc("2026-03-08T07:30:00Z")));
    // 1 November 2026: 02:00 EDT → 01:00 EST. 01:30 happens twice; it runs at the first (05:30 UTC) only.
    let first = next(&daily("01:30"), "America/New_York", "2026-10-31T12:00:00Z").unwrap();
    assert_eq!(first, utc("2026-11-01T05:30:00Z"));
    assert_eq!(next_after(&daily("01:30"), &tz("America/New_York"), first).unwrap(), Some(utc("2026-11-02T06:30:00Z")));
}

#[test]
fn weekly_runs_only_on_its_days_in_its_zone() {
    let timing = ScheduleTiming::Weekly { days: vec![1, 3, 5], time: "18:00".into() };
    // Friday 27 Nov 2026 at 18:00 in Tokyo is 09:00 UTC.
    assert_eq!(next(&timing, "Asia/Tokyo", "2026-11-27T08:00:00Z"), Some(utc("2026-11-27T09:00:00Z")));
    // After that, Monday 30 November.
    assert_eq!(next(&timing, "Asia/Tokyo", "2026-11-27T09:00:00Z"), Some(utc("2026-11-30T09:00:00Z")));
    assert!(validate(&ScheduleTiming::Weekly { days: vec![], time: "18:00".into() }).is_err());
}

#[test]
fn cron_lines_follow_the_classic_rules() {
    // Weekdays at 09:30 in Berlin, across the October fall-back (25 October 2026).
    let weekdays = cron("30 9 * * mon-fri");
    assert_eq!(next(&weekdays, "Europe/Berlin", "2026-10-23T08:00:00Z"), Some(utc("2026-10-26T08:30:00Z")));
    assert_eq!(next(&weekdays, "Europe/Berlin", "2026-10-22T08:00:00Z"), Some(utc("2026-10-23T07:30:00Z")));
    // Steps.
    assert_eq!(next(&cron("*/15 * * * *"), "UTC", "2026-11-29T10:07:00Z"), Some(utc("2026-11-29T10:15:00Z")));
    assert_eq!(next(&cron("5/20 * * * *"), "UTC", "2026-11-29T10:26:00Z"), Some(utc("2026-11-29T10:45:00Z")));
    // A step too large to add must not wrap around and add earlier minutes.
    assert_eq!(next(&cron("5/4294967295 * * * *"), "UTC", "2026-11-29T10:05:00Z"), Some(utc("2026-11-29T11:05:00Z")));
    // Day of month and weekday both restricted: either matches (1st of the month, or a Sunday).
    assert_eq!(next(&cron("0 0 1 * 0"), "UTC", "2026-11-29T01:00:00Z"), Some(utc("2026-12-01T00:00:00Z")));
    assert_eq!(next(&cron("0 0 1 * 0"), "UTC", "2026-11-28T01:00:00Z"), Some(utc("2026-11-29T00:00:00Z")));
    // 7 is Sunday too, and 29 February waits for a leap year.
    assert_eq!(next(&cron("0 12 * * 7"), "UTC", "2026-11-29T13:00:00Z"), Some(utc("2026-12-06T12:00:00Z")));
    assert_eq!(next(&cron("0 0 29 2 *"), "UTC", "2026-03-01T00:00:00Z"), Some(utc("2028-02-29T00:00:00Z")));
    assert_eq!(next(&cron("@daily"), "UTC", "2026-11-29T00:00:00Z"), Some(utc("2026-11-30T00:00:00Z")));
    // A step on a day field restricts it: every second day of the month, and every second
    // weekday (Sunday, Tuesday, Thursday, Saturday), not every day.
    assert_eq!(next(&cron("0 0 */2 * *"), "UTC", "2026-11-29T01:00:00Z"), Some(utc("2026-12-01T00:00:00Z")));
    assert_eq!(next(&cron("0 0 * * */2"), "UTC", "2026-11-29T01:00:00Z"), Some(utc("2026-12-01T00:00:00Z")));
    // With a step on one day field and a value on the other, both must match: a Monday
    // that is also an odd day of the month (30 November is even, 7 December is odd).
    assert_eq!(next(&cron("0 0 */2 * 1"), "UTC", "2026-11-29T01:00:00Z"), Some(utc("2026-12-07T00:00:00Z")));
}

#[test]
fn invalid_cron_lines_say_what_is_wrong() {
    let error = |expr: &str| validate(&cron(expr)).unwrap_err();
    assert!(error("* * *").contains("5 fields"), "{}", error("* * *"));
    assert!(error("75 * * * *").contains("Minute must be 0–59"));
    assert!(error("0 0 * foo *").contains("isn't a number"));
    assert!(error("0 0 30 2 *").contains("never comes"));
    assert!(error("*/0 * * * *").contains("step by 0"));
    assert!(error("0 9-5 * * *").contains("backwards"));
}

#[test]
fn missed_due_times_coalesce_into_one_run_and_the_next_time_is_after_now() {
    let timing = cron("*/10 * * * *");
    let (missed, next) = catch_up(&timing, &tz("UTC"), utc("2026-11-29T10:00:00Z"), utc("2026-11-29T10:35:00Z"), 1000).unwrap();
    assert_eq!((missed, next), (4, Some(utc("2026-11-29T10:40:00Z"))), "10:00, 10:10, 10:20 and 10:30 are one run");
    // A long outage stops counting at the cap but still lands after now.
    let (missed, next) = catch_up(&cron("* * * * *"), &tz("UTC"), utc("2026-10-01T00:00:00Z"), utc("2026-11-29T10:35:30Z"), 50).unwrap();
    assert_eq!((missed, next), (50, Some(utc("2026-11-29T10:36:00Z"))));
}

#[test]
fn weekly_keeps_its_weekday_across_spring_forward() {
    // Sunday 02:30 in New York: 8 March 2026 springs forward over 02:30, so it runs that Sunday at
    // 03:30 EDT (07:30 UTC), even asked late on Saturday evening, and again the next Sunday at 02:30.
    let sunday = ScheduleTiming::Weekly { days: vec![0], time: "02:30".into() };
    let first = next(&sunday, "America/New_York", "2026-03-08T04:00:00Z").unwrap();
    assert_eq!(first, utc("2026-03-08T07:30:00Z"), "Saturday 23:00 EST, the night before the gap");
    assert_eq!(next_after(&sunday, &tz("America/New_York"), first).unwrap(), Some(utc("2026-03-15T06:30:00Z")));
    // Saturday 23:30 asked on Friday evening: the gap is between asking and running, the weekday stays.
    let saturday = ScheduleTiming::Weekly { days: vec![6], time: "23:30".into() };
    assert_eq!(next(&saturday, "America/New_York", "2026-03-07T04:00:00Z"), Some(utc("2026-03-08T04:30:00Z")));
    assert_eq!(next(&saturday, "America/New_York", "2026-03-08T04:30:00Z"), Some(utc("2026-03-15T03:30:00Z")));
    // A zone that springs forward at midnight: Sunday 00:30 in Santiago on 6 September 2026 does not
    // exist and runs that Sunday at 01:30, not on Saturday or Monday.
    let midnight_gap = ScheduleTiming::Weekly { days: vec![0], time: "00:30".into() };
    assert_eq!(next(&midnight_gap, "America/Santiago", "2026-09-06T02:00:00Z"), Some(utc("2026-09-06T04:30:00Z")));
    // The repeated fall-back hour keeps its existing behavior for weekly too: first occurrence only.
    let repeated = ScheduleTiming::Weekly { days: vec![0], time: "01:30".into() };
    let first = next(&repeated, "America/New_York", "2026-11-01T03:00:00Z").unwrap();
    assert_eq!(first, utc("2026-11-01T05:30:00Z"));
    assert_eq!(next_after(&repeated, &tz("America/New_York"), first).unwrap(), Some(utc("2026-11-08T06:30:00Z")));
}

#[test]
fn after_finish_counts_from_the_previous_runs_end_and_never_coalesces() {
    let timing = ScheduleTiming::AfterFinish { minutes: 30 };
    assert_eq!(next(&timing, "UTC", "2026-11-29T09:00:00Z"), Some(utc("2026-11-29T09:30:00Z")));
    // No second due time exists until that run ends, so the preview lists one.
    assert_eq!(upcoming(&timing, &tz("UTC"), utc("2026-11-29T09:00:00Z"), 5).unwrap(), [utc("2026-11-29T09:30:00Z")]);
    // Hours late is still the one due time it had: missed rules cannot double-fire it.
    assert_eq!(catch_up(&timing, &tz("UTC"), utc("2026-11-29T09:30:00Z"), utc("2026-11-30T09:30:00Z"), 10_000).unwrap(), (1, None));
    assert!(validate(&ScheduleTiming::AfterFinish { minutes: 0 }).is_err());
}

#[test]
fn a_due_time_written_under_an_ahead_clock_is_recalculated() {
    let now = utc("2026-11-29T10:00:00Z");
    let recalculated = |timing: &ScheduleTiming, stored: &str| recalculated_next(timing, &tz("UTC"), utc(stored), now).unwrap();
    // A daily schedule whose stored time sits a month out, as written while
    // the clock was ahead, comes back to tomorrow's occurrence.
    assert_eq!(recalculated(&daily("09:00"), "2026-12-29T09:00:00Z"), Some(utc("2026-11-30T09:00:00Z")));
    // The stored time the timing itself produces, and one only a little past
    // it, stay put: a small gap self-heals at the next firing.
    assert_eq!(recalculated(&daily("09:00"), "2026-11-30T09:00:00Z"), None);
    assert_eq!(recalculated(&daily("09:00"), "2026-11-30T09:30:00Z"), None);
    // The grace edge itself: exactly one hour past the expected time stays,
    // one second further pulls back to it.
    assert_eq!(recalculated(&daily("09:00"), "2026-11-30T10:00:00Z"), None);
    assert_eq!(recalculated(&daily("09:00"), "2026-11-30T10:00:01Z"), Some(utc("2026-11-30T09:00:00Z")));
    // A due or past time is the firing path's business, never recalculated.
    assert_eq!(recalculated(&daily("09:00"), "2026-11-29T09:00:00Z"), None);
    // A one-time schedule keeps its picked time however far out it is.
    assert_eq!(recalculated(&ScheduleTiming::Once { at: utc("2027-06-01T09:00:00Z") }, "2027-06-01T09:00:00Z"), None);
    // A finish-relative wait longer than its interval comes back to one
    // interval from now; a wait inside the interval stays.
    let after_finish = ScheduleTiming::AfterFinish { minutes: 30 };
    assert_eq!(recalculated(&after_finish, "2026-12-29T10:30:00Z"), Some(utc("2026-11-29T10:30:00Z")));
    assert_eq!(recalculated(&after_finish, "2026-11-29T10:20:00Z"), None);
    // A cron occurrence years out that the line itself produces stays: the
    // stored time equals the timing's own next occurrence.
    assert_eq!(recalculated(&cron("0 0 29 2 *"), "2028-02-29T00:00:00Z"), None);
    // An every-hours grid point skipped by the stored time comes back.
    let every = ScheduleTiming::EveryHours { hours: 6, from: utc("2026-11-29T00:00:00Z") };
    assert_eq!(recalculated(&every, "2026-12-29T12:00:00Z"), Some(utc("2026-11-29T12:00:00Z")));
}
