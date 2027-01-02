// The schedule editor's summary, countdown and day caption, and the list's line: they name the machine, say what happens when it can't run, and keep the
// When choice that was picked.
import { describe, expect, test } from 'bun:test'
import type { Schedule, ScheduleDraft } from '../../../../packages/koko-client/src/types.ts'
import { cleanupNote, clockLabel, countdown, daysCaption, fitWords, fullWhen, listLine, outcomeLabel, presetOf, proposalReview, repoReview, summaryParts, timingPhrase, timingShort, whenLabel, whenPhrase } from './format.ts'

// The clock follows the locale the suite runs in ("9:00 AM" or "09:00"), so expected times come from the same formatter.
const nine = clockLabel('09:00')
const six = clockLabel('18:00')

const now = new Date(2026, 10, 29, 8, 0)
const tomorrowNine = new Date(2026, 10, 30, 9, 0).toISOString()
const weekdays: ScheduleDraft['timing'] = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }
const draft = (patch: Partial<ScheduleDraft> = {}) => ({ timing: weekdays, machine: { kind: 'home' }, missed: 'skip', enabled: true, ...patch }) as ScheduleDraft

describe('summaryParts', () => {
  test('the headline is the next run; the detail names the machine that keeps the timer', () => {
    const fedora = draft({ machine: { kind: 'fixed', machine_id: 'm1', name: 'fedora' } })
    // Kept on fedora: this computer can sleep.
    expect(summaryParts({ draft: fedora, machine: 'fedora', next: tomorrowNine, now })).toEqual({
      headline: `Next run tomorrow at ${nine}`,
      detail: 'Every weekday on fedora. fedora keeps the timer, so this computer can sleep. If fedora is off or asleep then, that run is skipped.',
      next: tomorrowNine,
    })
    // Kept here (made before fedora kept its own): this computer has to be awake.
    expect(summaryParts({ draft: fedora, machine: 'fedora', keeper: null, next: tomorrowNine, now }).detail).toBe(
      `Every weekday on fedora. Runs from this computer: it must be awake at ${nine}. If fedora is offline then, that run is skipped.`,
    )
  })
  test('this computer follows the missed-run rule; a new schedule says "First run"', () => {
    expect(summaryParts({ draft: draft({ missed: 'run_once' }), machine: 'this computer', next: tomorrowNine, creating: true, now }).headline).toBe(`First run tomorrow at ${nine}`)
    expect(summaryParts({ draft: draft({ missed: 'run_once' }), machine: 'this computer', next: tomorrowNine, now }).detail).toContain('it runs once when it’s back')
    expect(summaryParts({ draft: draft(), machine: 'this computer', next: tomorrowNine, now }).detail).toContain('that run is skipped')
  })
  test('any computer says which goes first; paused says so in the headline', () => {
    expect(summaryParts({ draft: draft({ machine: { kind: 'any' } }), machine: 'this computer', keeper: null, projectName: 'acme-web', next: tomorrowNine, now }).detail).toBe(`Every weekday on any computer that’s online. Runs from this computer: it must be awake at ${nine}. This computer goes first, else another online computer that has acme-web.`)
    expect(summaryParts({ draft: draft({ machine: { kind: 'any' } }), machine: 'this computer', keeper: 'fedora', projectName: 'acme-web', next: tomorrowNine, now }).detail).toBe(`Every weekday on any computer that’s online. Runs from fedora: it must be online at ${nine}. fedora goes first, else another online computer that has acme-web.`)
    expect(summaryParts({ draft: draft({ enabled: false }), machine: 'this computer', next: tomorrowNine, now })).toEqual({ headline: 'Paused', detail: `Once resumed, it runs every weekday at ${nine} on this computer.`, next: null })
  })
  test('a one-time schedule says its time once', () => {
    const parts = summaryParts({ draft: draft({ timing: { kind: 'once', at: tomorrowNine } }), machine: 'this computer', next: tomorrowNine, now })
    expect(parts.headline).toBe(`Next run tomorrow at ${nine}`)
    expect(parts.detail).not.toContain(nine)
  })
})

describe('countdown and days', () => {
  test('the countdown rounds to what a glance needs', () => {
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString()
    expect(countdown(at(0.4), now)).toBe('now')
    expect(countdown(at(5), now)).toBe('in 5 min')
    expect(countdown(at(192), now)).toBe('in 3 h 12 min')
    expect(countdown(at(14 * 60 + 20), now)).toBe('in 14 h')
    expect(countdown(at(3 * 1440), now)).toBe('in 3 days')
  })
  test('an unreadable stored date reads as unknown, never throws or counts NaN', () => {
    expect(whenLabel('not-a-date', now)).toBe('')
    expect(whenPhrase('not-a-date', now)).toBe('')
    expect(fullWhen('not-a-date')).toBe('')
    expect(countdown('not-a-date', now)).toBe('')
    expect(timingPhrase({ kind: 'once', at: 'not-a-date' })).toBe('once, date unknown')
    expect(timingShort({ kind: 'once', at: 'not-a-date' })).toBe('Once, date unknown')
    expect(cleanupNote({ cleanup_at: 'not-a-date' })).toBeNull()
    const parts = summaryParts({ draft: draft(), machine: 'this computer', next: 'not-a-date', now })
    expect(parts.headline).toBe('Next run unknown')
    expect(parts.next).toBeNull()
  })
  test('the caption under the day pills names the pattern', () => {
    expect(daysCaption([1, 2, 3, 4, 5])).toBe('Every weekday')
    expect(daysCaption([0, 1, 2, 3, 4, 5, 6])).toBe('Every day')
    expect(daysCaption([6, 0])).toBe('Every weekend')
    expect(daysCaption([5, 1])).toBe('Mondays and Fridays')
    expect(daysCaption([])).toBe('Pick at least one day')
  })
})

describe('timing words', () => {
  const base = { ...draft(), name: 'x', prompt: 'x', project_id: 'p', provider: { kind: 'claude-code', instance: 'default' }, time_zone: '', thread_policy: 'new_each', id: 's', created_at: '', updated_at: '' } as unknown as Schedule
  test('presets keep "certain days" apart from weekdays', () => {
    expect(presetOf(weekdays)).toBe('weekdays')
    expect(presetOf({ kind: 'weekly', days: [1, 3], time: '18:00' })).toBe('days')
    expect(presetOf({ kind: 'weekly', days: [5, 1, 2, 3, 4, 5], time: '18:00' })).toBe('weekdays')
    expect(timingPhrase({ kind: 'weekly', days: [5, 1], time: '18:00' })).toBe(`every Monday and Friday at ${six}`)
    expect(timingPhrase({ kind: 'every_hours', hours: 1, from: '' })).toBe('every hour')
    expect(timingPhrase({ kind: 'after_finish', minutes: 30 })).toBe('30 minutes after each run finishes')
    expect(timingShort({ kind: 'after_finish', minutes: 30 })).toBe('30 min after it finishes')
    expect(presetOf({ kind: 'after_finish', minutes: 30 })).toBe('after_finish')
  })
  test('a day-and-time cron line reads in words, long and short', () => {
    const halfEight = clockLabel('08:30')
    const halfSix = clockLabel('18:30')
    expect(timingPhrase({ kind: 'cron', expr: '30 8 * * 1-5' })).toBe(`every weekday at ${halfEight}`)
    expect(timingShort({ kind: 'cron', expr: '30 8 * * 1-5' })).toBe(`Weekdays at ${halfEight}`)
    expect(timingPhrase({ kind: 'cron', expr: '30 18 * * 1,5' })).toBe(`every Monday and Friday at ${halfSix}`)
    expect(timingShort({ kind: 'cron', expr: '30 18 * * 1,5' })).toBe(`Mon, Fri at ${halfSix}`)
    expect(timingPhrase({ kind: 'cron', expr: '0 10 * * 0,6' })).toBe(`every weekend at ${clockLabel('10:00')}`)
    expect(timingShort({ kind: 'cron', expr: '0 10 * * 0,6' })).toBe(`Weekends at ${clockLabel('10:00')}`)
    expect(timingShort({ kind: 'weekly', days: [6, 0], time: '10:00' })).toBe(`Weekends at ${clockLabel('10:00')}`)
    expect(timingPhrase({ kind: 'cron', expr: '0 9 * * 1' })).toBe(`every Monday at ${nine}`)
    expect(timingShort({ kind: 'cron', expr: '0 9 * * 1' })).toBe(`Mondays at ${nine}`)
    expect(timingPhrase({ kind: 'cron', expr: '15 9 * * *' })).toBe(`every day at ${clockLabel('09:15')}`)
    expect(timingShort({ kind: 'cron', expr: '15 9 * * *' })).toBe(`Every day at ${clockLabel('09:15')}`)
  })
  test('a cron line outside that shape keeps the fallback wording', () => {
    for (const expr of ['*/10 * * * *', '0 9 1 * *', '0 9 * 1 *', '0 9,17 * * 1-5', '0 9 * * 1-5/2']) {
      expect(timingPhrase({ kind: 'cron', expr })).toBe(`on the cron line “${expr}”`)
      expect(timingShort({ kind: 'cron', expr })).toBe('Custom timing')
    }
  })
  test('the summary and the approval banner use the same cron words', () => {
    const cron = draft({ timing: { kind: 'cron', expr: '30 8 * * 1-5' } })
    const parts = summaryParts({ draft: cron, machine: 'this computer', keeper: null, next: tomorrowNine, now })
    expect(parts.detail).toContain('Every weekday on this computer.')
    expect(parts.detail).toContain(`must be awake at ${clockLabel('08:30')}`)
    expect(summaryParts({ draft: draft({ timing: { kind: 'cron', expr: '30 8 * * 1-5' }, enabled: false }), machine: 'this computer', next: tomorrowNine, now }).detail).toBe(
      `Once resumed, it runs every weekday at ${clockLabel('08:30')} on this computer.`,
    )
    const shared = { ...cron, name: 'Nightly', prompt: 'p', permission_mode: 'supervised', repo: { key: 'nightly', content_hash: 'a' } } as unknown as Schedule
    expect(repoReview(shared, 'Claude Code')!.body).toContain(`every weekday at ${clockLabel('08:30')}`)
  })
  test('the list line puts a failed last run and a pause before the timing', () => {
    expect(listLine({ ...base, machine: { kind: 'fixed', machine_id: 'm1', name: 'old name' } }, { machine: 'fedora', project: 'acme-web' }).text).toBe(`Weekdays at ${nine} · acme-web · fedora`)
    expect(listLine(base, { project: 'acme-web' }).text).toBe(`Weekdays at ${nine} · acme-web`)
    expect(listLine(base).text).toBe(`Weekdays at ${nine}`)
    expect(listLine({ ...base, enabled: false }, { project: 'acme-web' }).text).toBe('Paused')
    expect(listLine({ ...base, enabled: false, paused_reason: 'The thread this schedule continues moved to fedora.' }).text).toBe('Paused · its thread moved')
    // A permission-block pause outranks the failed run that caused it.
    expect(listLine({ ...base, enabled: false, paused_reason: 'Paused after two scheduled runs in a row needed permission nobody answered.', last_run: { outcome: 'failed', thread_id: 't' } as Schedule['last_run'] })).toEqual({ text: 'Paused · needs permission', tone: 'danger' })
    expect(listLine({ ...base, enabled: false }).text).toBe('Paused')
    expect(listLine({ ...base, waiting_reason: 'Waiting for a confirmed wake after sleep.' }, { project: 'acme-web' })).toEqual({ text: 'Waiting for this computer to wake', tone: 'muted' })
    expect(listLine({ ...base, waiting_reason: 'Waiting for a slot: 8 schedule runs are already going.' }, { project: 'acme-web' })).toEqual({ text: 'Waiting for a slot', tone: 'muted' })
    expect(listLine({ ...base, last_run: { outcome: 'failed' } as Schedule['last_run'] })).toEqual({ text: 'Last run didn’t start', tone: 'danger' })
    // A steer-or-start run waiting in the queue reads Queued, never as a finished run.
    expect(listLine({ ...base, last_run: { outcome: 'starting', queued: true } as Schedule['last_run'] })).toEqual({ text: 'Queued behind the running turn', tone: 'muted' })
    expect(outcomeLabel({ outcome: 'starting', queued: true, occurrences: 1, trigger: 'scheduled' } as Schedule['last_run'] & object)).toBe('Queued')
    // A run whose turn failed has a thread to open; one that never started has none.
    expect(listLine({ ...base, last_run: { outcome: 'failed', thread_id: 't' } as Schedule['last_run'] })).toEqual({ text: 'Last run failed', tone: 'danger' })
  })
  test('a long line is cut at a whole word, never after a separator', () => {
    expect(fitWords('Weekdays at 9:00 AM · acme-web', 40)).toBe('Weekdays at 9:00 AM · acme-web')
    expect(fitWords('Weekdays at 9:00 AM · koko-website-redesign · fedora', 40)).toBe('Weekdays at 9:00 AM · koko-website…')
    expect(fitWords('Weekdays at 9:00 AM · koko-website-redesign', 26)).toBe('Weekdays at 9:00 AM…')
    // A character wider than the room left is dropped whole, never split into half a glyph.
    expect(fitWords('\u{1F680}\u{1F680}\u{1F680}', 4)).toBe('\u{1F680}…')
    expect(fitWords('\u{1F1EE}\u{1F1E9}\u{1F1EE}\u{1F1E9}', 5)).toBe('\u{1F1EE}\u{1F1E9}…')
    expect(fitWords('cafe\u0301 bar', 5)).toBe('caf…')
    const nightly = { ...base, timing: { kind: 'daily', time: '02:00' }, machine: { kind: 'fixed', machine_id: 'm1', name: 'fedora' } } as Schedule
    const two = clockLabel('02:00')
    expect(listLine(nightly, { project: 'koko-website-redesign' }, 32 + two.length).text).toBe(`Every day at ${two} · koko… · fedora`)
    expect(listLine(nightly, { project: 'koko-website-redesign' }, 25 + two.length).text).toBe(`Every day at ${two} · koko…`)
    expect(listLine(nightly, { project: 'koko-website-redesign' }, 99).text).toBe(`Every day at ${two} · koko-website-redesign · fedora`)
  })
})

describe('repoReview', () => {
  const shared = (repo: Schedule['repo'], patch: Partial<Schedule> = {}) => ({ ...draft(), name: 'Nightly', prompt: 'p', permission_mode: 'supervised', repo, ...patch }) as Schedule
  test('a local schedule has no banner', () => {
    expect(repoReview(shared(null), 'Claude Code')).toBeNull()
  })
  test('an unapproved entry asks for approval and says what the approval lets it do', () => {
    const review = repoReview(shared({ key: 'nightly', content_hash: 'a' }), 'Claude Code')!
    expect(review.approve).toBe(true)
    expect(review.tone).toBe('warning')
    expect(review.body).toContain('Claude Code runs the prompt below in this project every weekday')
    expect(review.body).toContain('asks before it edits files or runs commands')
    expect(review.body).toContain('long time to finish')
  })
  test('full access is called out', () => {
    const review = repoReview(shared({ key: 'nightly', content_hash: 'a' }, { permission_mode: 'full-access' }), 'Codex')!
    expect(review.tone).toBe('danger')
    expect(review.body).toContain('full access')
  })
  test('a changed entry asks again; an approved, unreadable or removed one has nothing to approve', () => {
    expect(repoReview(shared({ key: 'k', content_hash: 'b', approved_hash: 'a' }), 'x')).toMatchObject({ approve: true, title: 'A shared schedule changed' })
    expect(repoReview(shared({ key: 'k', content_hash: 'a', approved_hash: 'a' }), 'x')).toMatchObject({ approve: false, tone: 'info' })
    expect(repoReview(shared({ key: 'k', content_hash: '', approved_hash: 'a', problem: 'Unknown field `foo`.' }), 'x')).toMatchObject({ approve: false, tone: 'danger' })
    expect(repoReview(shared({ key: 'k', content_hash: 'a', approved_hash: 'a', retired_at: '2026-12-12T00:00:00Z' }), 'x')).toMatchObject({ approve: false, tone: 'neutral' })
  })
})

describe('outcomeLabel', () => {
  const run = (patch: Record<string, unknown>) => ({ outcome: 'started', trigger: 'catch_up', occurrences: 1, ...patch }) as never
  test('sleep is named only when the run carries sleep evidence', () => {
    expect(outcomeLabel(run({ after_sleep: true }))).toBe('Ran late after sleep')
    expect(outcomeLabel(run({}))).toBe('Ran late')
    expect(outcomeLabel(run({ outcome: 'skipped', after_sleep: true, occurrences: 3 }))).toBe('Skipped after sleep · 3 missed runs')
  })
  test('a script approval says how long a run can take', () => {
    const shared = { ...draft(), name: 'Backup', prompt: '', script: 'backup.sh', permission_mode: 'supervised', repo: { key: 'backup', content_hash: 'a' } } as unknown as Schedule
    expect(repoReview(shared, 'Claude Code')!.body).toContain('long-running: the script can run for up to 10 minutes')
  })
})

describe('proposalReview', () => {
  const proposed = (proposal: Schedule['proposal'], patch: Partial<Schedule> = {}) => ({ ...draft(), name: 'Nightly', prompt: 'p', permission_mode: 'supervised', proposal, ...patch }) as Schedule
  const waiting = { thread_id: 't', proposed_at: '2026-12-15T00:00:00Z', revision: 1, content_hash: 'a' }
  test('a schedule nobody proposed, or one already approved, has no banner', () => {
    expect(proposalReview(proposed(null), 'Claude Code')).toBeNull()
    expect(proposalReview(proposed({ ...waiting, approved_hash: 'a' }), 'Claude Code')).toBeNull()
  })
  test('a waiting proposal says what approving lets it do, and a revision says so', () => {
    const review = proposalReview(proposed(waiting), 'Claude Code')!
    expect(review).toMatchObject({ approve: true, tone: 'warning', title: 'An agent proposed this schedule' })
    expect(review.body).toContain('Claude Code runs the prompt below in this project every weekday')
    expect(review.body).toContain('A run can take a long time to finish')
    expect(proposalReview(proposed({ ...waiting, revision: 2 }), 'x')!.title).toBe('An agent revised this schedule')
    expect(proposalReview(proposed(waiting, { permission_mode: 'full-access' }), 'x')!.tone).toBe('danger')
  })
  test('the list line asks for approval first, then counts failures nobody has seen', () => {
    expect(listLine(proposed(waiting))).toEqual({ text: 'Needs your approval', tone: 'danger' })
    const approved = proposed({ ...waiting, approved_hash: 'a' })
    expect(listLine({ ...approved, unseen_failed_runs: 3 })).toEqual({ text: '3 failed runs since you looked', tone: 'danger' })
    expect(listLine({ ...approved, unseen_failed_runs: 1, last_run: { outcome: 'failed', thread_id: 't' } as Schedule['last_run'] }).text).toBe('Last run failed')
  })
})

describe('finished one-time schedules (#1523)', () => {
  const done = { timing: { kind: 'once', at: '2026-11-01T09:00:00Z' }, enabled: true, next_run_at: null, machine: { kind: 'home' } } as unknown as Schedule
  test('the list line and the page give the cleanup date, and say nothing without one', () => {
    expect(listLine(done)).toEqual({ text: 'Done', tone: 'muted' })
    expect(cleanupNote(done)).toBeNull()
    const expiring = { ...done, cleanup_at: '2026-11-08T09:00:00Z' }
    expect(listLine(expiring).text.startsWith('Done · removed ')).toBe(true)
    expect(cleanupNote(expiring)!.body).toContain('Its threads and files are kept.')
  })
})
