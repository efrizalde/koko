import { cronDayAndTime } from '../../../../packages/koko-client/src/cronTiming.ts'
import type { ScheduleTiming } from '../../../../packages/koko-client/src/types.ts'
import type { Preset } from './format.ts'

// Bun exposes Temporal before the project's TypeScript lib does.
declare const Temporal: {
  Instant: { from(iso: string): { toZonedDateTimeISO(zone: string): {
    toPlainDate(): { toString(): string; add(duration: { days: number }): { toString(): string } }
    toPlainTime(): { toString(): string }
  } } }
  ZonedDateTime: { from(value: string, options?: { disambiguation: 'reject' }): { toInstant(): { toString(): string } } }
}

function zonedTime(iso: string, zone: string) {
  return Temporal.Instant.from(iso).toZonedDateTimeISO(zone || Intl.DateTimeFormat().resolvedOptions().timeZone)
}

export function wallTime(iso: string, zone: string) {
  const at = zonedTime(iso, zone)
  return { date: at.toPlainDate().toString(), time: at.toPlainTime().toString().slice(0, 5) }
}

// Never silently normalize an invalid date or choose between two instants at a DST transition.
export function onceAt(date: string, time: string, zone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  try {
    return Temporal.ZonedDateTime.from(`${date}T${time}[${zone || Intl.DateTimeFormat().resolvedOptions().timeZone}]`, { disambiguation: 'reject' }).toInstant().toString()
  } catch {
    return null
  }
}

function pad(n: number) {
  return String(n).padStart(2, '0')
}

/** Local `YYYY-MM-DD` and `HH:MM` of an instant. */
export function localParts(iso: string) {
  const at = new Date(iso)
  return { date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`, time: `${pad(at.getHours())}:${pad(at.getMinutes())}` }
}

/** The time of day a timing runs at, for carrying it over to another choice. */
function timeOf(timing: ScheduleTiming, zone?: string): string {
  if (timing.kind === 'daily' || timing.kind === 'weekly') return timing.time
  if (timing.kind === 'once') return (zone === undefined ? localParts(timing.at) : wallTime(timing.at, zone)).time
  return '09:00'
}

/** The timing a When choice starts with, carrying the time of day over. */
export function timingFor(preset: Preset, from: ScheduleTiming, zone?: string): ScheduleTiming {
  // The proposal panel has explicit Daily, Weekly and Cron choices. Preserve the
  // clock and selected days between them. The page keeps its existing presets.
  const cron = zone !== undefined && from.kind === 'cron' ? cronDayAndTime(from.expr) : null
  const time = cron?.time ?? timeOf(from, zone)
  switch (preset) {
    case 'once': {
      if (zone !== undefined) {
        const today = zonedTime(new Date().toISOString(), zone).toPlainDate()
        // Prefer tomorrow, or the following day if that clock time skips or repeats.
        const at = onceAt(today.add({ days: 1 }).toString(), time, zone) ?? onceAt(today.add({ days: 2 }).toString(), time, zone)!
        return { kind: 'once', at }
      }
      const at = new Date(Date.now() + 86_400_000)
      const [hour, minute] = time.split(':').map(Number)
      at.setHours(hour ?? 9, minute ?? 0, 0, 0)
      return { kind: 'once', at: at.toISOString() }
    }
    case 'every_hours':
      return { kind: 'every_hours', hours: from.kind === 'every_hours' ? from.hours : from.kind === 'after_finish' ? Math.max(1, Math.round(from.minutes / 60)) : 1, from: new Date().toISOString() }
    case 'after_finish':
      return { kind: 'after_finish', minutes: from.kind === 'after_finish' ? from.minutes : from.kind === 'every_hours' ? from.hours * 60 : 30 }
    case 'daily':
      return { kind: 'daily', time }
    case 'weekdays':
      return { kind: 'weekly', days: [1, 2, 3, 4, 5], time }
    case 'days':
      return { kind: 'weekly', days: from.kind === 'weekly' ? from.days : cron?.days ?? (zone === undefined ? [1] : [1, 2, 3, 4, 5]), time }
    case 'cron': {
      if (from.kind === 'cron') return from
      const days = zone === undefined ? '1-5' : from.kind === 'weekly' && from.days.length ? from.days.join(',') : '*'
      const [hour, minute] = time.split(':').map(Number)
      return { kind: 'cron', expr: `${minute} ${hour} * * ${days}` }
    }
  }
}
