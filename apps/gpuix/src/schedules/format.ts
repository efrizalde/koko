// Words for schedules: when one runs, where, what happens when it can't, and how a run went. The editor's summary card and
// the list's second line are built here, so both say the same thing in the same words.
import { cronDayAndTime } from '../../../../packages/koko-client/src/cronTiming.ts'
import { graphemePrefixWithinUnits } from '../../../../packages/koko-client/src/text.ts'
import { REPO_SCHEDULES_FILE, proposalApproved, type Schedule, type ScheduleDraft, type ScheduleRun, type ScheduleTiming } from '../../../../packages/koko-client/src/types.ts'

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const WEEKDAYS = '1,2,3,4,5'

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/** A stored date the app cannot read: Intl formatting throws on it, so every date word below answers empty or unknown instead. */
function unreadable(at: Date) {
  return Number.isNaN(at.getTime())
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const fullOptions: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
const fullFormat = new Intl.DateTimeFormat(undefined, fullOptions)
const longDateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
const shortDateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
const weekdayLong = new Intl.DateTimeFormat(undefined, { weekday: 'long' })
const days = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' })

/** "Today 09:00", "Tomorrow 09:00", "Fri 09:00" within a week, else "Dec 4, 09:00". */
export function whenLabel(iso: string, now = new Date()): string {
  const at = new Date(iso)
  if (unreadable(at)) return ''
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  if (sameDay(at, now)) return `Today ${timeFormat.format(at)}`
  if (sameDay(at, tomorrow)) return `Tomorrow ${timeFormat.format(at)}`
  const days = (at.getTime() - now.getTime()) / 86_400_000
  if (days > 0 && days < 6) return weekdayFormat.format(at)
  return dateFormat.format(at)
}

/** The same instant inside a sentence: "today at 9:00 AM", "tomorrow at 9:00 AM", "Friday at 5:00 PM", "Thursday, December 3 at 10:00 AM". */
export function whenPhrase(iso: string, now = new Date()): string {
  const at = new Date(iso)
  if (unreadable(at)) return ''
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  const time = timeFormat.format(at)
  if (sameDay(at, now)) return `today at ${time}`
  if (sameDay(at, tomorrow)) return `tomorrow at ${time}`
  const ahead = (at.getTime() - now.getTime()) / 86_400_000
  if (ahead > 0 && ahead < 6) return `${weekdayLong.format(at)} at ${time}`
  return `${longDateFormat.format(at)} at ${time}`
}

export function fullWhen(iso: string, timeZone?: string): string {
  if (unreadable(new Date(iso))) return ''
  if (timeZone) {
    return new Intl.DateTimeFormat(undefined, { ...fullOptions, timeZone }).format(new Date(iso))
  }
  return fullFormat.format(new Date(iso))
}

/** "09:00" → "9:00 AM" (or "09:00" where the locale uses a 24-hour clock). */
export function clockLabel(time: string): string {
  const [hour, minute] = time.split(':').map(Number)
  const at = new Date(2000, 0, 1, hour ?? 0, minute ?? 0)
  return timeFormat.format(at)
}

/** The choices the When menu offers; `days` and `weekdays` are both `weekly` timings. */
export type Preset = 'daily' | 'weekdays' | 'days' | 'every_hours' | 'after_finish' | 'once' | 'cron'

export const PRESETS: { value: Exclude<Preset, 'cron'>; label: string }[] = [
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Every weekday' },
  { value: 'days', label: 'Certain days of the week' },
  { value: 'every_hours', label: 'Every hour' },
  { value: 'after_finish', label: 'After each run finishes' },
  { value: 'once', label: 'Once' },
]

export function presetOf(timing: ScheduleTiming): Preset {
  if (timing.kind === 'weekly') return [...new Set(timing.days)].sort().join() === WEEKDAYS ? 'weekdays' : 'days'
  return timing.kind
}

/** "every weekday at 9:00 AM", "every Monday and Friday at 6:00 PM", "every 4 hours", "once on Thursday, December 3 at 10:00 AM". */
export function timingPhrase(timing: ScheduleTiming): string {
  switch (timing.kind) {
    case 'once': {
      const at = new Date(timing.at)
      return unreadable(at) ? 'once, date unknown' : `once on ${longDateFormat.format(at)} at ${timeFormat.format(at)}`
    }
    case 'every_hours':
      return timing.hours === 1 ? 'every hour' : `every ${timing.hours} hours`
    case 'after_finish':
      return timing.minutes === 1 ? '1 minute after each run finishes' : `${timing.minutes} minutes after each run finishes`
    case 'daily':
      return `every day at ${clockLabel(timing.time)}`
    case 'weekly':
      return weeklyPhrase(timing.days, timing.time)
    case 'cron': {
      // A line that names only days and a time of day reads in the same words as a weekly timing.
      const read = cronDayAndTime(timing.expr)
      return read ? weeklyPhrase(read.days, read.time) : `on the cron line “${timing.expr.trim()}”`
    }
  }
}

function weeklyPhrase(daySet: readonly number[], time: string): string {
  const sorted = [...new Set(daySet)].sort()
  const at = clockLabel(time)
  if (sorted.length === 7) return `every day at ${at}`
  if (sorted.join() === WEEKDAYS) return `every weekday at ${at}`
  if (sorted.join() === '0,6') return `every weekend at ${at}`
  if (sorted.length === 0) return `on no days yet`
  return `every ${days.format(sorted.map((d) => DAY_NAMES[d]!))} at ${at}`
}

/** The list's second line: how often, short. "Weekdays at 9:00 AM", "Every 4 hours", "Once, Thu, Dec 3". */
export function timingShort(timing: ScheduleTiming): string {
  switch (timing.kind) {
    case 'once': {
      const at = new Date(timing.at)
      return unreadable(at) ? 'Once, date unknown' : `Once, ${shortDateFormat.format(at)}`
    }
    case 'every_hours':
      return timing.hours === 1 ? 'Every hour' : `Every ${timing.hours} hours`
    case 'after_finish':
      return timing.minutes === 1 ? '1 min after it finishes' : `${timing.minutes} min after it finishes`
    case 'daily':
      return `Every day at ${clockLabel(timing.time)}`
    case 'weekly':
      return weeklyShort(timing.days, timing.time)
    case 'cron': {
      const read = cronDayAndTime(timing.expr)
      return read ? weeklyShort(read.days, read.time) : 'Custom timing'
    }
  }
}

function weeklyShort(daySet: readonly number[], time: string): string {
  const sorted = [...new Set(daySet)].sort()
  const at = clockLabel(time)
  if (sorted.length === 7) return `Every day at ${at}`
  if (sorted.join() === WEEKDAYS) return `Weekdays at ${at}`
  if (sorted.join() === '0,6') return `Weekends at ${at}`
  if (sorted.length === 1) return `${DAY_NAMES[sorted[0]!]}s at ${at}`
  return `${sorted.map((d) => DAY_NAMES[d]!.slice(0, 3)).join(', ')} at ${at}`
}

/**
 * What the list row says under the name: a problem or a pause first, else how often, the project, and the machine when it isn't
 * this computer ("Weekdays at 9:00 AM · acme-web · fedora"). Past `max` characters the project name is cut at a word so the
 * machine stays; when not even its first word fits beside the machine, the machine goes and the line is cut instead.
 */
export function listLine(schedule: Schedule, names: { machine?: string; project?: string; away?: string } = {}, max = Infinity): { text: string; tone: 'normal' | 'muted' | 'danger' } {
  // Kept on a machine that is away: its last known copy, which can't be changed or run now.
  if (names.away) return { text: fitWords(`${names.away} is offline`, max), tone: 'muted' }
  // Due, but held (wake confirmation, or a free run slot): say so instead of the timing it missed.
  if (schedule.waiting_reason) return { text: fitWords(waitingTitle(schedule.waiting_reason), max), tone: 'muted' }
  // An agent proposed it (#106): nothing else about it matters until a person approves it.
  if (schedule.proposal && !proposalApproved(schedule.proposal)) return { text: 'Needs your approval', tone: 'danger' }
  const unseen = schedule.unseen_failed_runs ?? 0
  if (unseen > 1) return { text: `${unseen} failed runs since you looked`, tone: 'danger' }
  // A daemon pause outranks the failed run that caused it: the pause is what needs a person.
  if (!schedule.enabled && schedule.paused_reason) return { text: pausedTitle(schedule.paused_reason), tone: 'danger' }
  if (schedule.last_run?.queued) return { text: 'Queued behind the running turn', tone: 'muted' }
  if (schedule.last_run?.outcome === 'failed') return { text: schedule.last_run.thread_id ? 'Last run failed' : 'Last run didn’t start', tone: 'danger' }
  if (!schedule.enabled) return { text: 'Paused', tone: 'muted' }
  if (schedule.timing.kind === 'once' && !schedule.next_run_at) {
    const cleanup = schedule.cleanup_at ? new Date(schedule.cleanup_at) : null
    return { text: cleanup && !unreadable(cleanup) ? `Done · removed ${shortDateFormat.format(cleanup)}` : 'Done', tone: 'muted' }
  }
  const where = schedule.machine.kind === 'fixed' ? (names.machine ?? schedule.machine.name) : schedule.machine.kind === 'any' ? 'any computer' : ''
  const line = (project?: string) => [timingShort(schedule.timing), project, where].filter(Boolean).join(' · ')
  const full = line(names.project)
  if (full.length <= max || !names.project || !where) return { text: fitWords(full, max), tone: 'normal' }
  // The project's first word and the machine both fit: cut the project. Else the project matters more than the machine.
  const room = max - line().length - 3
  if (room > names.project.split(/[ -]/)[0]!.length) return { text: line(fitWords(names.project, room)), tone: 'normal' }
  return { text: fitWords([timingShort(schedule.timing), names.project].join(' · '), max), tone: 'normal' }
}

/** What a finished one-time schedule's page says about its automatic removal (#1523). */
export function cleanupNote(schedule: Pick<Schedule, 'cleanup_at'>): { title: string; body: string } | null {
  if (!schedule.cleanup_at || unreadable(new Date(schedule.cleanup_at))) return null
  return {
    title: `Removed on ${longDateFormat.format(new Date(schedule.cleanup_at))}`,
    body: 'This schedule is done. It and its run history are removed then unless you edit or run it. Its threads and files are kept.',
  }
}

/**
 * The short name of a daemon pause, from its reason: repeated permission blocks, or the kept thread moving.
 * The full reason, with the way out, is on the schedule's page.
 */
export function pausedTitle(reason: string): string {
  return reason.startsWith('Paused after') ? 'Paused · needs permission' : 'Paused · its thread moved'
}

/** The short name of a wait, from the daemon's reason: a run slot, or the wake after sleep. */
export function waitingTitle(reason: string): string {
  return reason.startsWith('Waiting for a slot') ? 'Waiting for a slot' : 'Waiting for this computer to wake'
}

/**
 * `text` cut at the last whole word that fits `max` characters, with "…": words end at spaces and at the hyphens of names like
 * "koko-website-redesign"; a separator never ends the line, and a character at the cut goes whole or not at all.
 */
export function fitWords(text: string, max: number): string {
  if (text.length <= max) return text
  const room = graphemePrefixWithinUnits(text, Math.max(1, max - 1))
  const end = Math.max(room.lastIndexOf(' '), room.lastIndexOf('-'))
  const cut = (end > 0 ? room.slice(0, end) : room).replace(/[\s·,-]+$/, '')
  return `${cut}…`
}

export interface SummaryInput {
  draft: Pick<ScheduleDraft, 'timing' | 'machine' | 'missed' | 'enabled'>
  /** The name to say for the machine ("this computer", "fedora"). */
  machine: string
  /** The machine that keeps the timer, when it isn't the one that runs it: `null` for this computer, else its name. Absent when
   * they are the same machine. */
  keeper?: string | null
  projectName?: string
  /** The next run, when known. */
  next?: string | null
  /** Not saved yet: "First run" instead of "Next run". */
  creating?: boolean
  now?: Date
}

export function outcomeLabel(run: ScheduleRun): string {
  if (run.queued) return 'Queued'
  const missed = run.occurrences > 1 ? ` · ${run.occurrences} missed runs` : ''
  switch (run.outcome) {
    case 'starting':
      return 'Starting…'
    case 'started':
      return (run.trigger === 'manual' ? 'Ran now' : run.after_sleep ? 'Ran late after sleep' : run.trigger === 'catch_up' ? 'Ran late' : 'Ran') + missed
    case 'skipped':
      return (run.after_sleep ? 'Skipped after sleep' : 'Skipped') + missed
    case 'succeeded':
      return (run.trigger === 'manual' ? 'Ran now' : run.after_sleep ? 'Ran late after sleep' : run.trigger === 'catch_up' ? 'Ran late' : 'Ran') + missed
    case 'failed':
      return run.thread_id ? 'Failed' : 'Didn’t start'
  }
}

/** How long until a run: "in 5 min", "in 3 h 12 min", "in 14 h", "in 3 days"; "now" within the minute. */
export function countdown(iso: string, now = new Date()): string {
  const at = new Date(iso)
  if (unreadable(at)) return ''
  const minutes = Math.round((at.getTime() - now.getTime()) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `in ${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours < 10) return rest ? `in ${hours} h ${rest} min` : `in ${hours} h`
  if (hours < 48) return `in ${Math.round(minutes / 60)} h`
  return `in ${Math.round(minutes / 1440)} days`
}

/** Under the day pills: what the chosen days amount to ("Every weekday", "Every day", "Mondays and Fridays"). */
export function daysCaption(days: readonly number[]): string {
  const sorted = [...new Set(days)].sort()
  if (sorted.length === 0) return 'Pick at least one day'
  if (sorted.length === 7) return 'Every day'
  if (sorted.join() === WEEKDAYS) return 'Every weekday'
  if (sorted.join() === '0,6') return 'Every weekend'
  return list(sorted.map((d) => `${DAY_NAMES[d]}s`))
}
const list = (items: string[]) => days.format(items)

/**
 * The summary card's two lines: the next run as the headline ("First run tomorrow at 9:00 AM"), and how often, where and what
 * happens when the computer can't run it as the detail. Paused and finished schedules say so in the headline.
 */
export function summaryParts({ draft, machine, keeper, projectName, next, creating, now = new Date() }: SummaryInput): { headline: string; detail: string; next: string | null } {
  const timing = timingPhrase(draft.timing)
  const place = draft.machine.kind === 'any' ? 'on any computer that’s online' : `on ${machine}`
  const how = `${timing.charAt(0).toUpperCase()}${timing.slice(1)} ${place}.`
  if (!draft.enabled) return { headline: 'Paused', detail: `Once resumed, it runs ${timing} ${place}.`, next: null }
  const timeOfDay = draft.timing.kind === 'daily' || draft.timing.kind === 'weekly' ? draft.timing.time : draft.timing.kind === 'cron' ? cronDayAndTime(draft.timing.expr)?.time : undefined
  const at = timeOfDay ? `at ${clockLabel(timeOfDay)}` : 'then'
  // The machine that keeps the timer has to be awake when a run is due; it is named whenever it isn't the one that runs it.
  const timer = keeper === undefined ? '' : keeper === null ? `Runs from this computer: it must be awake ${at}. ` : `Runs from ${keeper}: it must be online ${at}. `
  const asleep = (name: string) => draft.missed === 'skip' ? `If ${name} is off or asleep then, that run is skipped.` : `If ${name} is off or asleep then, it runs once when it’s back.`
  const missed = timer + (draft.machine.kind === 'home'
    ? asleep('this computer')
    : draft.machine.kind === 'fixed'
      ? keeper === undefined ? `${machine} keeps the timer, so this computer can sleep. ${asleep(machine)}` : `If ${machine} is offline then, that run is skipped.`
      : `${keeper ? `${keeper} goes first` : 'This computer goes first'}, else another online computer that has ${projectName ?? 'the project'}.`)
  if (!next) return { headline: draft.timing.kind === 'once' && !creating ? 'It has run' : draft.timing.kind === 'after_finish' && !creating ? 'Next run after this one finishes' : 'No run coming up', detail: how, next: null }
  // The headline already says the time of day; the detail says only how often and where.
  const often = timeOfDay ? how.replace(` at ${clockLabel(timeOfDay)}`, '') : how
  const detail = draft.timing.kind === 'once' ? missed : `${often} ${missed}`
  if (unreadable(new Date(next))) return { headline: 'Next run unknown', detail, next: null }
  const headline = `${creating ? 'First run' : 'Next run'} ${whenPhrase(next, now)}`
  return { headline, detail, next }
}

export const PERMISSION_WORDS: Record<NonNullable<ScheduleDraft['permission_mode']>, string> = {
  supervised: 'asks before it edits files or runs commands',
  'accept-edits': 'edits files without asking, and asks before it runs commands',
  auto: 'asks only before actions it detects as unsafe',
  'full-access': 'has full access to the internet and every file on this computer, without asking',
}

/**
 * A shared schedule's banner (#300): what it is, whether it may run here, and, while it waits for approval, everything the
 * approval lets it do. Approving lets a file anyone with push access wrote run an agent on this computer, so the review names
 * the agent, its permissions and when it runs, and calls out full access.
 */
// A run can be long: say so before approval, with the script cap where there is one.
function longRunningWords(schedule: Schedule): string {
  return schedule.script ? ' Each run is long-running: the script can run for up to 10 minutes.' : ' A run can take a long time to finish.'
}

export function repoReview(schedule: Schedule, agent: string): { tone: 'info' | 'warning' | 'danger' | 'neutral'; title: string; body: string; detail?: string; approve: boolean } | null {
  const repo = schedule.repo
  if (!repo) return null
  const file = REPO_SCHEDULES_FILE
  if (repo.retired_at) return { tone: 'neutral', title: 'Removed from the repository', body: `Its entry left ${file}, so it won’t run again. Its past runs stay below, and you can delete it.`, approve: false }
  // The daemon's reason can quote the parser, so it goes behind "Show details".
  if (!repo.content_hash) return { tone: 'danger', title: `Its entry in ${file} can’t be read`, body: 'It won’t run until the file is fixed.', detail: repo.problem ?? undefined, approve: false }
  if (repo.approved_hash === repo.content_hash) return { tone: 'info', title: `Shared in ${file}`, body: 'Approved on this computer. To change it, edit the file; any change needs your approval again.', approve: false }
  const permission = PERMISSION_WORDS[schedule.permission_mode ?? 'supervised']
  const what = `If you approve, ${agent} runs the prompt below in this project ${timingPhrase(schedule.timing)}, and ${permission}.${longRunningWords(schedule)}`
  const changed = repo.approved_hash ? 'Its entry changed since you approved it, so it’s paused. ' : ''
  return {
    tone: schedule.permission_mode === 'full-access' ? 'danger' : 'warning',
    title: repo.approved_hash ? 'A shared schedule changed' : 'A schedule shared in this repository',
    body: `${changed}${what} Anyone who can change ${file} wrote this, so read it before you approve.`,
    approve: true,
  }
}

/**
 * An agent's proposed schedule (#106) while it waits for approval: what approving lets it do, like a shared schedule's review.
 * Null once approved, and for a schedule nobody proposed.
 */
export function proposalReview(schedule: Schedule, agent: string): { tone: 'warning' | 'danger'; title: string; body: string; approve: true } | null {
  const proposal = schedule.proposal
  if (!proposal || proposalApproved(proposal)) return null
  const permission = PERMISSION_WORDS[schedule.permission_mode ?? 'supervised']
  const changed = proposal.approved_hash ? 'It changed since you approved it, so it’s paused. ' : ''
  return {
    tone: schedule.permission_mode === 'full-access' ? 'danger' : 'warning',
    title: proposal.revision > 1 ? 'An agent revised this schedule' : 'An agent proposed this schedule',
    body: `${changed}If you approve, ${agent} runs the prompt below in this project ${timingPhrase(schedule.timing)}, and ${permission}.${longRunningWords(schedule)} It won’t run until you approve it.`,
    approve: true,
  }
}
