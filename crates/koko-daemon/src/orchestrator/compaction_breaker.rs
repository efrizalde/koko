//! Break out of repeated compactions that do not shrink the context (#1048).
//!
//! A harness whose compaction keeps landing at or above the waterline it
//! started from can compact over and over, paying each time and losing detail
//! each time, without ever making progress. This tracks compaction outcomes
//! for one live session: after [`MAX_INEFFECTIVE`] consecutive compactions
//! that left the context at or above where they started, the turn is ended
//! with an actionable error instead of compacting again. One effective
//! compaction clears the count, and a new user message after a trip re-arms
//! the breaker.
//!
//! Waterlines come only from what drivers actually report: the last context
//! usage before a compaction notice is where it started, and either the
//! notice's own post-compaction size (Claude Code reports `pre_tokens` /
//! `post_tokens`) or the latest usage reported after it is where it landed.
//! A compaction with no reported size on either side is not counted, and a
//! pending outcome is only judged once a usage report has arrived after the
//! notice, or the next notice reports the size it starts from, so a stale
//! pre-compaction reading never counts as the result.
//! Harnesses that never report a context size never trip the breaker.

/// Consecutive ineffective compactions that trip the breaker. Conservative:
/// one odd reading (a summary call's own usage, a large tool result landing
/// right after) must not end a healthy long turn.
pub(super) const MAX_INEFFECTIVE: u32 = 3;

/// Per-session compaction outcome tracking. Lives on the live session, so the
/// count survives across turns and dies with the process it describes.
#[derive(Debug, Default)]
pub(super) struct CompactionBreaker {
    /// Latest reported context size, in tokens.
    last_usage: Option<u64>,
    /// A compaction finished at this waterline and its outcome is not judged
    /// yet: no usage has been reported since its notice.
    pending_from: Option<u64>,
    /// A usage report arrived after the pending compaction's notice, so
    /// `last_usage` is a post-compaction reading.
    usage_since_pending: bool,
    /// Consecutive compactions judged ineffective.
    ineffective: u32,
    /// The breaker tripped and has not been re-armed by a new user message.
    tripped: bool,
    /// The model this session was last told to run.
    model: Option<String>,
    /// The latest model switch recorded inside this session, if any.
    model_switch: Option<(String, String)>,
}

impl CompactionBreaker {
    /// Record the model a turn runs on. A change from the model this same
    /// session ran before is a mid-session switch, named in the trip error;
    /// the first model a session runs is not a switch.
    pub(super) fn note_model(&mut self, model: Option<&str>) {
        let model = model.map(str::to_string);
        if let (Some(previous), Some(current)) = (&self.model, &model)
            && previous != current
        {
            self.model_switch = Some((previous.clone(), current.clone()));
        }
        if model.is_some() {
            self.model = model;
        }
    }

    /// A new user message after a trip re-arms the breaker: the person read
    /// the error and chose to continue. Without a trip the count survives
    /// across turns, so ordinary messages change nothing.
    pub(super) fn note_user_message(&mut self) {
        if self.tripped {
            self.tripped = false;
            self.ineffective = 0;
            self.pending_from = None;
            self.usage_since_pending = false;
        }
    }

    /// Record a context usage report.
    pub(super) fn note_usage(&mut self, used_tokens: u64) {
        self.last_usage = Some(used_tokens);
        if let Some(from) = self.pending_from {
            if used_tokens < from {
                // Clearly effective: clear at once. A reading at or above the
                // start is only confirmed at the next notice or turn settle,
                // since some harnesses first report the summarization call's
                // own size, which is not the new context's waterline.
                self.pending_from = None;
                self.usage_since_pending = false;
                self.ineffective = 0;
            } else {
                self.usage_since_pending = true;
            }
        }
    }

    /// A compaction finished. `pre_tokens` / `post_tokens` are the sizes the
    /// notice itself reported, when it reported any. Returns the trip error
    /// when this compaction (or the still-unjudged one before it) was the
    /// [`MAX_INEFFECTIVE`]th ineffective one in a row.
    pub(super) fn note_compacted(&mut self, pre_tokens: Option<u64>, post_tokens: Option<u64>) -> Option<String> {
        if self.tripped {
            return None;
        }
        // The previous compaction was never judged and the harness is already
        // compacting again: the latest reading since its notice is where it
        // landed, which is what sent the harness back to compacting. This
        // notice's own starting size is that reading when it reports one,
        // even when no usage report arrived between the two notices.
        if let Some(trip) = self.judge_pending(pre_tokens) {
            return Some(trip);
        }
        let from = pre_tokens.or(self.last_usage)?;
        match post_tokens {
            Some(post) => self.judge(from, post),
            None => {
                self.pending_from = Some(from);
                self.usage_since_pending = false;
                None
            }
        }
    }

    /// The turn settled. Judge a pending compaction from the latest reading
    /// since its notice, if one arrived; without one the outcome stays
    /// pending into the next turn rather than guessing from a stale reading.
    pub(super) fn note_turn_settled(&mut self) -> Option<String> {
        if self.tripped {
            return None;
        }
        self.judge_pending(None)
    }

    fn judge_pending(&mut self, landing: Option<u64>) -> Option<String> {
        let from = self.pending_from?;
        let post = match landing {
            Some(post) => post,
            None if self.usage_since_pending => self.last_usage?,
            None => return None,
        };
        self.pending_from = None;
        self.usage_since_pending = false;
        self.judge(from, post)
    }

    fn judge(&mut self, from: u64, post: u64) -> Option<String> {
        if post < from {
            self.ineffective = 0;
            return None;
        }
        self.ineffective += 1;
        if self.ineffective < MAX_INEFFECTIVE {
            return None;
        }
        self.tripped = true;
        Some(self.trip_message(from, post))
    }

    fn trip_message(&self, from: u64, post: u64) -> String {
        let mut message = format!(
            "Compaction is not shrinking this conversation: the last {MAX_INEFFECTIVE} compactions each left the \
             context at or above where they started (the latest went from {from} to {post} tokens), so Koko \
             stopped this turn instead of compacting again. Start a new thread, or switch to a model with a \
             larger context window. Send a new message to try again in this thread."
        );
        if let Some((previous, current)) = &self.model_switch {
            message
                .push_str(&format!(" This session switched models from {previous} to {current} along the way; switching back may help."));
        }
        message
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One ineffective compaction judged from the notice's own sizes.
    fn ineffective(breaker: &mut CompactionBreaker) -> Option<String> {
        breaker.note_compacted(Some(180_000), Some(185_000))
    }

    #[test]
    fn repeated_ineffective_compactions_trip_with_an_actionable_message() {
        let mut breaker = CompactionBreaker::default();
        assert_eq!(ineffective(&mut breaker), None);
        assert_eq!(ineffective(&mut breaker), None);
        let trip = ineffective(&mut breaker).expect("the third ineffective compaction trips");
        assert!(trip.contains("not shrinking"), "{trip}");
        assert!(trip.contains("180000 to 185000"), "{trip}");
        assert!(trip.contains("new thread"), "{trip}");
        // No recorded model switch: the message does not guess a cause.
        assert!(!trip.contains("switched models"), "{trip}");
        // Tripped: further compactions do not trip again.
        assert_eq!(ineffective(&mut breaker), None);
    }

    #[test]
    fn one_effective_compaction_clears_the_count() {
        let mut breaker = CompactionBreaker::default();
        assert_eq!(ineffective(&mut breaker), None);
        assert_eq!(ineffective(&mut breaker), None);
        assert_eq!(breaker.note_compacted(Some(180_000), Some(40_000)), None);
        assert_eq!(ineffective(&mut breaker), None);
        assert_eq!(ineffective(&mut breaker), None);
        assert!(ineffective(&mut breaker).is_some());
    }

    #[test]
    fn a_new_user_message_after_a_trip_rearms_and_ordinary_ones_keep_the_count() {
        let mut breaker = CompactionBreaker::default();
        assert_eq!(ineffective(&mut breaker), None);
        breaker.note_user_message();
        assert_eq!(ineffective(&mut breaker), None, "the count survives across turns");
        assert!(ineffective(&mut breaker).is_some());
        breaker.note_user_message();
        assert_eq!(ineffective(&mut breaker), None, "re-armed after the trip");
        assert_eq!(ineffective(&mut breaker), None);
        assert!(ineffective(&mut breaker).is_some());
    }

    #[test]
    fn outcomes_without_reported_sizes_are_judged_from_usage_reports() {
        let mut breaker = CompactionBreaker::default();
        for _ in 0..MAX_INEFFECTIVE {
            breaker.note_usage(180_000);
            assert_eq!(breaker.note_compacted(None, None), None);
            breaker.note_usage(182_000);
            // Judged when the turn settles, from the post-compaction reading.
            let trip = breaker.note_turn_settled();
            if breaker.ineffective < MAX_INEFFECTIVE {
                assert_eq!(trip, None);
            } else {
                assert!(trip.is_some());
            }
        }
    }

    #[test]
    fn a_compaction_with_no_post_reading_is_not_judged_from_a_stale_one() {
        let mut breaker = CompactionBreaker::default();
        breaker.note_usage(180_000);
        assert_eq!(breaker.note_compacted(None, None), None);
        // No usage since the notice: settling judges nothing, and the next
        // compaction notice does not invent a result either.
        assert_eq!(breaker.note_turn_settled(), None);
        assert_eq!(breaker.note_compacted(None, None), None);
        assert_eq!(breaker.ineffective, 0);
        // A harness that reports no sizes at all never counts.
        let mut silent = CompactionBreaker::default();
        for _ in 0..MAX_INEFFECTIVE {
            assert_eq!(silent.note_compacted(None, None), None);
            assert_eq!(silent.note_turn_settled(), None);
        }
    }

    #[test]
    fn compacting_again_judges_the_previous_compaction() {
        let mut breaker = CompactionBreaker::default();
        breaker.note_usage(180_000);
        // Each notice after the first judges the previous landing, which the
        // usage report since it put back at the waterline.
        assert_eq!(breaker.note_compacted(None, None), None);
        breaker.note_usage(181_000);
        assert_eq!(breaker.note_compacted(None, None), None);
        breaker.note_usage(182_000);
        assert_eq!(breaker.note_compacted(None, None), None);
        breaker.note_usage(183_000);
        assert!(breaker.note_compacted(None, None).is_some(), "the third ineffective landing trips");
    }

    #[test]
    fn a_notice_reporting_only_its_starting_size_judges_the_previous_compaction() {
        // A harness that reports where each compaction starts but never
        // where it lands, and sends no usage report between notices: the
        // next starting size is where the previous compaction landed, so
        // repeated ineffective compactions still trip instead of each
        // pending outcome overwriting the one before it.
        let mut breaker = CompactionBreaker::default();
        assert_eq!(breaker.note_compacted(Some(180_000), None), None);
        assert_eq!(breaker.note_compacted(Some(181_000), None), None);
        assert_eq!(breaker.note_compacted(Some(182_000), None), None);
        assert!(breaker.note_compacted(Some(183_000), None).is_some(), "the third ineffective landing trips");

        // A starting size below where the previous compaction began means
        // that compaction did shrink the context, so it clears the count.
        let mut breaker = CompactionBreaker::default();
        assert_eq!(ineffective(&mut breaker), None);
        assert_eq!(breaker.note_compacted(Some(180_000), None), None);
        assert_eq!(breaker.note_compacted(Some(40_000), Some(38_000)), None);
        assert_eq!(breaker.ineffective, 0);
    }

    #[test]
    fn a_recorded_model_switch_is_named_and_the_first_model_is_not_one() {
        let mut breaker = CompactionBreaker::default();
        breaker.note_model(Some("model-a"));
        breaker.note_model(Some("model-a"));
        breaker.note_model(Some("model-b"));
        assert_eq!(ineffective(&mut breaker), None);
        assert_eq!(ineffective(&mut breaker), None);
        let trip = ineffective(&mut breaker).expect("trips");
        assert!(trip.contains("switched models from model-a to model-b"), "{trip}");
    }
}
