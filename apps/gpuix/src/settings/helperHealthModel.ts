// Copy for the helper-model health notice (#297): which features are
// affected, why each candidate failed, and what generated instead. Pure, so
// the wording is testable without a daemon.
import type { HelperCandidateHealth, HelperTextFeature } from '../../../../packages/koko-client/src/types.ts'

const FEATURE_LABEL: Record<HelperTextFeature, string> = {
  thread_titles: 'thread titles',
  thread_recaps: 'thread recaps',
  commit_messages: 'commit messages',
  pull_request_text: 'pull request text',
  thread_asides: 'side questions',
  pal_drafts: 'Pal drafts',
  pal_group_plans: 'Pal group plans',
}

const list = (items: string[]) =>
  items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`

/** Every affected feature across the surfaced candidates, in a stable order. */
export function affectedFeatures(candidates: HelperCandidateHealth[]): string {
  const order: HelperTextFeature[] = ['thread_titles', 'thread_recaps', 'thread_asides', 'commit_messages', 'pull_request_text', 'pal_drafts', 'pal_group_plans']
  return list(order.filter((feature) => candidates.some((c) => c.features.includes(feature))).map((f) => FEATURE_LABEL[f]))
}

/** One line per candidate: the reason, the pause when there is one, and the substitute that covered. */
export function candidateLine(candidate: HelperCandidateHealth, label: (kind: string) => string): string {
  const parts = [candidate.reason]
  if (candidate.paused_for_ms) parts.push(`paused for ${Math.max(1, Math.round(candidate.paused_for_ms / 1000))}s`)
  else if (candidate.failure === 'runtime' && candidate.failures_in_window >= 3)
    parts.push(`${candidate.failures_in_window} of the last 10 requests failed`)
  if (candidate.substitute) parts.push(`${label(candidate.substitute)} is generating instead`)
  return parts.join(' · ')
}

/** The notice heading: names the affected features, nothing more. */
export function helperHealthTitle(candidates: HelperCandidateHealth[]): string {
  const features = affectedFeatures(candidates)
  return features ? `Generated ${features} need attention` : 'Generated text needs attention'
}

/**
 * The spoken notice: the visible title and each candidate's reason and
 * substitute, with pause seconds and failure counts left out so a refresh
 * that only moves those numbers cannot re-announce the same notice. Empty
 * before any notice stands; once one has stood and cleared, the recovery
 * speaks instead of silence.
 */
export function helperHealthSpoken(candidates: HelperCandidateHealth[], label: (kind: string) => string, hadNotice: boolean): string {
  if (candidates.length === 0) return hadNotice ? 'Generated text is working again.' : ''
  const lines = candidates.map((candidate) => {
    const parts = [candidate.reason]
    if (candidate.paused_for_ms) parts.push('paused')
    if (candidate.substitute) parts.push(`${label(candidate.substitute)} is generating instead`)
    return parts.join(' · ')
  })
  return `${helperHealthTitle(candidates)}. ${lines.join('. ')}.`
}
