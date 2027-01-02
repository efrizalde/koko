use koko_protocol::methods::{TranscriptOpeningGap, TranscriptPageBudget};
use koko_protocol::{EventSeq, TranscriptEntry, TurnId};
use std::borrow::Borrow;

fn seq(entry: &TranscriptEntry) -> EventSeq {
    match entry {
        TranscriptEntry::Visual { seq, .. }
        | TranscriptEntry::BrowserOpen { seq, .. }
        | TranscriptEntry::Image { seq, .. }
        | TranscriptEntry::User { seq, .. }
        | TranscriptEntry::Assistant { seq, .. }
        | TranscriptEntry::ToolCall { seq, .. }
        | TranscriptEntry::Approval { seq, .. }
        | TranscriptEntry::TurnSummary { seq, .. }
        | TranscriptEntry::RuntimeTask { seq, .. }
        | TranscriptEntry::Notice { seq, .. }
        | TranscriptEntry::Reverted { seq, .. }
        | TranscriptEntry::OutsideRepoChanged { seq, .. }
        | TranscriptEntry::OutsideEditsDetected { seq, .. }
        | TranscriptEntry::PullRequestLinked { seq, .. }
        | TranscriptEntry::Rotation { seq, .. }
        | TranscriptEntry::SessionCleared { seq, .. }
        | TranscriptEntry::SettingsChanged { seq, .. }
        | TranscriptEntry::ContextChanged { seq, .. }
        | TranscriptEntry::AgentUpdated { seq, .. }
        | TranscriptEntry::History { seq, .. }
        | TranscriptEntry::Forked { seq, .. }
        | TranscriptEntry::PalConsultation { seq, .. } => *seq,
    }
}

/// Page the completed projection, not the raw events: a tool's launch and its
/// completion may be far apart. Keep equal-sequence entries together so a cursor
/// can never skip a row. The initial page also includes unfinished older rows so
/// live deltas always have their beginning. Full-history callers retain ordering.
pub fn transcript_page(
    entries: Vec<TranscriptEntry>,
    limit: Option<u32>,
    before: Option<EventSeq>,
) -> (Vec<TranscriptEntry>, Option<EventSeq>) {
    page_entries(entries, limit, before)
}

/// A cached projection only clones the requested rows, not the entire history.
pub fn transcript_page_ref(
    entries: &[TranscriptEntry],
    limit: Option<u32>,
    before: Option<EventSeq>,
) -> (Vec<TranscriptEntry>, Option<EventSeq>) {
    transcript_page_ref_with(entries, limit, before, false)
}

/// The most rows a page may grow by to reach the start of its oldest turn.
/// A turn of an agent that ran thousands of tools is still one page (~600 B
/// per row without tool output); past this the page starts mid-turn and the
/// client asks again.
pub const WHOLE_TURN_EXTRA_ENTRIES: usize = 4000;

/// Like [`transcript_page_ref`]; `whole_turns` widens the page to the first row
/// of its oldest turn (up to [`WHOLE_TURN_EXTRA_ENTRIES`] more rows). Clients
/// render one row per turn: a page of 120 tool calls from the middle of a long
/// turn added nothing to the screen, and a reader scrolled through up to 17 such
/// pages before the next prompt appeared.
pub fn transcript_page_ref_with(
    entries: &[TranscriptEntry],
    limit: Option<u32>,
    before: Option<EventSeq>,
    whole_turns: bool,
) -> (Vec<TranscriptEntry>, Option<EventSeq>) {
    let Some(limit) = limit else { return (entries.to_vec(), None) };
    // Keep the legacy stable-sort behavior for callers with unordered entries.
    // The common ordered case can page the borrowed slice without allocating
    // and sorting a reference to every historical row on each request.
    if !entries.windows(2).all(|pair| seq(&pair[0]) <= seq(&pair[1])) {
        let mut sorted: Vec<&TranscriptEntry> = entries.iter().collect();
        sorted.sort_by_key(|entry| seq(entry));
        return page_sorted(&sorted, limit, before, whole_turns);
    }
    page_sorted(entries, limit, before, whole_turns)
}

/// The serialized size of a row, counted without allocating the JSON.
pub fn transcript_entry_bytes(entry: &TranscriptEntry) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    // Writing to a counter cannot fail; a row that cannot serialize would fail the whole response anyway.
    let _ = serde_json::to_writer(&mut count, entry);
    count.0
}

/// A page sized by a [`TranscriptPageBudget`] instead of a row count: the newest rows before `before` that
/// cover at most `turns` turns (the page starts where its oldest turn starts), `max_rows` rows and `max_bytes`
/// serialized bytes. Equal-sequence rows stay together and the newest group is always included, so a cursor
/// always makes progress. Rows of the nil turn (notices outside a turn) do not count as a turn. The initial page
/// adds unfinished older rows exactly as [`transcript_page_ref_with`] does; they are not counted.
pub fn transcript_page_budget_ref(
    entries: &[TranscriptEntry],
    budget: TranscriptPageBudget,
    before: Option<EventSeq>,
) -> (Vec<TranscriptEntry>, Option<EventSeq>) {
    if !entries.windows(2).all(|pair| seq(&pair[0]) <= seq(&pair[1])) {
        let mut sorted: Vec<&TranscriptEntry> = entries.iter().collect();
        sorted.sort_by_key(|entry| seq(entry));
        return page_budget_sorted(&sorted, budget, before);
    }
    page_budget_sorted(entries, budget, before)
}

fn page_budget_sorted<T: Borrow<TranscriptEntry>>(
    entries: &[T],
    budget: TranscriptPageBudget,
    before: Option<EventSeq>,
) -> (Vec<TranscriptEntry>, Option<EventSeq>) {
    let at = |index: usize| entries[index].borrow();
    let end = before.map_or(entries.len(), |before| entries.partition_point(|entry| seq(entry.borrow()) < before));
    let (max_turns, max_rows, max_bytes) = (budget.turns.max(1) as usize, budget.max_rows.max(1) as usize, budget.max_bytes as usize);
    let mut start = end;
    let (mut rows, mut bytes) = (0usize, 0usize);
    let mut turns: Vec<TurnId> = Vec::new();
    while start > 0 {
        let mut group = start - 1;
        while group > 0 && seq(at(group - 1)) == seq(at(group)) {
            group -= 1;
        }
        let mut new_turns: Vec<TurnId> = Vec::new();
        for index in group..start {
            let turn = turn(at(index));
            if !turn.is_nil() && !turns.contains(&turn) && !new_turns.contains(&turn) {
                new_turns.push(turn);
            }
        }
        let group_rows = start - group;
        let first = start == end;
        if !first && (turns.len() + new_turns.len() > max_turns || rows + group_rows > max_rows) {
            break;
        }
        let group_bytes: usize = (group..start).map(|index| transcript_entry_bytes(at(index))).sum();
        if !first && bytes.saturating_add(group_bytes) > max_bytes {
            break;
        }
        rows += group_rows;
        bytes = bytes.saturating_add(group_bytes);
        turns.extend(new_turns);
        start = group;
    }
    let cursor = (start > 0).then(|| seq(at(start)));
    let live_prefix = if before.is_none() { &entries[..start] } else { &[] };
    let page = live_prefix
        .iter()
        .map(Borrow::borrow)
        .filter(|entry| {
            matches!(
                entry,
                TranscriptEntry::Assistant { complete: false, .. }
                    | TranscriptEntry::ToolCall { complete: false, .. }
                    | TranscriptEntry::PalConsultation { status: koko_protocol::PalConsultationStatus::Running, .. }
            )
        })
        .chain(entries[start..end].iter().map(Borrow::borrow))
        .cloned()
        .collect();
    (page, cursor)
}

/// An opening page (#532) that holds only the tail of one long turn also
/// carries that turn's starting message, with the skipped middle described as
/// a gap the client draws between the two. Only a page made entirely of that
/// one turn qualifies: a notice or another turn after it means the reader
/// opening at the end is not inside the long turn, so nothing is pulled in.
/// The cursor is untouched, so older paging fills the gap first.
pub fn with_opening_prompt(
    entries: &[TranscriptEntry],
    mut page: Vec<TranscriptEntry>,
    cursor: Option<EventSeq>,
) -> (Vec<TranscriptEntry>, Option<TranscriptOpeningGap>) {
    let Some(before_seq) = cursor else { return (page, None) };
    let Some(first) = page.first() else { return (page, None) };
    let only = turn(first);
    if only.is_nil() || page.iter().any(|entry| turn(entry) != only || seq(entry) < before_seq) {
        return (page, None);
    }
    // The page tail starts at the cursor; everything of this turn before it
    // was skipped, and its first row must be the starting message.
    let tail = entries.partition_point(|entry| seq(entry) < before_seq);
    let mut start = tail;
    while start > 0 && turn(&entries[start - 1]) == only {
        start -= 1;
    }
    if start == tail || !matches!(entries[start], TranscriptEntry::User { .. }) {
        return (page, None);
    }
    let skipped_rows = tail - start - 1;
    if skipped_rows == 0 {
        return (page, None);
    }
    let gap = TranscriptOpeningGap {
        turn_id: only,
        after_seq: seq(&entries[start]),
        before_seq,
        skipped_rows: skipped_rows.min(u32::MAX as usize) as u32,
    };
    page.insert(0, entries[start].clone());
    (page, Some(gap))
}

fn turn(entry: &TranscriptEntry) -> TurnId {
    match entry {
        TranscriptEntry::Visual { turn_id, .. }
        | TranscriptEntry::BrowserOpen { turn_id, .. }
        | TranscriptEntry::Image { turn_id, .. }
        | TranscriptEntry::User { turn_id, .. }
        | TranscriptEntry::Assistant { turn_id, .. }
        | TranscriptEntry::ToolCall { turn_id, .. }
        | TranscriptEntry::Approval { turn_id, .. }
        | TranscriptEntry::TurnSummary { turn_id, .. }
        | TranscriptEntry::RuntimeTask { turn_id, .. }
        | TranscriptEntry::Notice { turn_id, .. }
        | TranscriptEntry::Reverted { turn_id, .. }
        | TranscriptEntry::OutsideRepoChanged { turn_id, .. }
        | TranscriptEntry::OutsideEditsDetected { turn_id, .. }
        | TranscriptEntry::PullRequestLinked { turn_id, .. }
        | TranscriptEntry::Rotation { turn_id, .. }
        | TranscriptEntry::SessionCleared { turn_id, .. }
        | TranscriptEntry::SettingsChanged { turn_id, .. }
        | TranscriptEntry::ContextChanged { turn_id, .. }
        | TranscriptEntry::AgentUpdated { turn_id, .. }
        | TranscriptEntry::History { turn_id, .. }
        | TranscriptEntry::Forked { turn_id, .. }
        | TranscriptEntry::PalConsultation { turn_id, .. } => *turn_id,
    }
}

fn page_sorted<T: Borrow<TranscriptEntry>>(
    entries: &[T],
    limit: u32,
    before: Option<EventSeq>,
    whole_turns: bool,
) -> (Vec<TranscriptEntry>, Option<EventSeq>) {
    let at = |index: usize| entries[index].borrow();
    let end = before.map_or(entries.len(), |before| entries.partition_point(|entry| seq(entry.borrow()) < before));
    let mut start = end.saturating_sub(limit.max(1) as usize);
    let same_seq_start = |mut start: usize| {
        while start > 0 && seq(at(start - 1)) == seq(at(start)) {
            start -= 1;
        }
        start
    };
    start = same_seq_start(start);
    if whole_turns && start < end {
        let floor = start.saturating_sub(WHOLE_TURN_EXTRA_ENTRIES);
        let oldest = turn(at(start));
        while start > floor && turn(at(start - 1)) == oldest {
            start -= 1;
        }
        start = same_seq_start(start);
    }
    let cursor = (start > 0).then(|| seq(at(start)));
    // Unfinished older rows are part of the initial page, even when they fall
    // before its nominal boundary. They must not be discarded to save memory.
    let live_prefix = if before.is_none() { &entries[..start] } else { &[] };
    let page = live_prefix
        .iter()
        .map(Borrow::borrow)
        .filter(|entry| {
            matches!(
                entry,
                TranscriptEntry::Assistant { complete: false, .. }
                    | TranscriptEntry::ToolCall { complete: false, .. }
                    | TranscriptEntry::PalConsultation { status: koko_protocol::PalConsultationStatus::Running, .. }
            )
        })
        .chain(entries[start..end].iter().map(Borrow::borrow))
        .cloned()
        .collect();
    (page, cursor)
}

fn page_entries<T: Borrow<TranscriptEntry>>(
    mut entries: Vec<T>,
    limit: Option<u32>,
    before: Option<EventSeq>,
) -> (Vec<T>, Option<EventSeq>) {
    let Some(limit) = limit else { return (entries, None) };
    if let Some(before) = before {
        entries.retain(|entry| seq(entry.borrow()) < before);
    }
    entries.sort_by_key(|entry| seq(entry.borrow()));
    let mut start = entries.len().saturating_sub(limit.max(1) as usize);
    while start > 0 && seq(entries[start - 1].borrow()) == seq(entries[start].borrow()) {
        start -= 1;
    }
    let cursor = (start > 0).then(|| seq(entries[start].borrow()));
    let mut page = entries.split_off(start);
    if before.is_none() {
        entries.retain(|entry| {
            matches!(
                entry.borrow(),
                TranscriptEntry::Assistant { complete: false, .. }
                    | TranscriptEntry::ToolCall { complete: false, .. }
                    | TranscriptEntry::PalConsultation { status: koko_protocol::PalConsultationStatus::Running, .. }
            )
        });
        entries.append(&mut page);
        page = entries;
    }
    (page, cursor)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use koko_protocol::{NoticeLevel, TurnId};

    fn entries(sequences: &[EventSeq]) -> Vec<TranscriptEntry> {
        sequences
            .iter()
            .map(|&seq| TranscriptEntry::Notice {
                turn_id: TurnId::nil(),
                seq,
                level: NoticeLevel::Info,
                text: format!("entry {seq}"),
                at: Utc::now(),
                data: None,
                problem: None,
            })
            .collect()
    }

    #[test]
    fn older_pages_preserve_every_entry_including_equal_sequence_boundaries() {
        let sequences = [1, 2, 3, 3, 4, 5, 6];
        let (latest, cursor) = transcript_page(entries(&sequences), Some(3), None);
        assert_eq!(latest.iter().map(seq).collect::<Vec<_>>(), [4, 5, 6]);
        assert_eq!(cursor, Some(4));
        let (middle, cursor) = transcript_page(entries(&sequences), Some(2), cursor);
        assert_eq!(middle.iter().map(seq).collect::<Vec<_>>(), [3, 3]);
        assert_eq!(cursor, Some(3));
        let (oldest, cursor) = transcript_page(entries(&sequences), Some(2), cursor);
        assert_eq!(oldest.iter().map(seq).collect::<Vec<_>>(), [1, 2]);
        assert_eq!(cursor, None);
    }

    #[test]
    fn empty_and_legacy_calls_have_no_cursor() {
        assert!(transcript_page(vec![], Some(60), None).0.is_empty());
        let (all, cursor) = transcript_page(entries(&[3, 1, 2]), None, None);
        assert_eq!(all.iter().map(seq).collect::<Vec<_>>(), [3, 1, 2]);
        assert_eq!(cursor, None);
        assert!(transcript_page(entries(&[1, 2]), Some(60), Some(1)).0.is_empty());
    }

    #[test]
    fn initial_page_keeps_the_beginning_of_older_live_rows() {
        let mut all = entries(&[2, 3, 4]);
        all.insert(
            0,
            TranscriptEntry::Assistant {
                id: koko_protocol::MessageId::nil(),
                turn_id: TurnId::nil(),
                seq: 1,
                origin: Default::default(),
                segment: 0,
                text: "Beginning of the live response".into(),
                thinking: None,
                thinking_complete: false,
                at: Utc::now(),
                complete: false,
            },
        );
        let (page, cursor) = transcript_page(all.clone(), Some(2), None);
        assert_eq!(page.iter().map(seq).collect::<Vec<_>>(), [1, 3, 4]);
        assert_eq!(cursor, Some(3));
        let (older, cursor) = transcript_page(all, Some(2), cursor);
        assert_eq!(older.iter().map(seq).collect::<Vec<_>>(), [1, 2]);
        assert_eq!(cursor, None);
    }

    #[test]
    fn borrowed_pages_match_owned_pages_for_sorted_and_unordered_inputs() {
        let mut random = 0x4b79_6265_726e_u64;
        for len in 0..64 {
            let mut sequences = Vec::new();
            for _ in 0..len {
                random = random.wrapping_mul(6364136223846793005).wrapping_add(1);
                sequences.push(((random >> 32) % 13) as EventSeq - 3);
            }
            for sorted in [false, true] {
                let mut all = entries(&sequences);
                if sorted {
                    all.sort_by_key(seq);
                }
                for limit in [None, Some(0), Some(1), Some(3), Some(60)] {
                    for before in [None, Some(-4), Some(0), Some(8), Some(EventSeq::MAX)] {
                        let expected = transcript_page(all.clone(), limit, before);
                        let actual = transcript_page_ref(&all, limit, before);
                        assert_eq!(
                            serde_json::to_value(actual).unwrap(),
                            serde_json::to_value(expected).unwrap(),
                            "len={len}, sorted={sorted}, limit={limit:?}, before={before:?}",
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn borrowed_initial_pages_preserve_live_rows_and_equal_sequence_groups() {
        let mut all = entries(&[1, 2, 2, 3, 4, 4, 5]);
        all[0] = TranscriptEntry::Assistant {
            id: koko_protocol::MessageId::nil(),
            turn_id: TurnId::nil(),
            seq: 1,
            origin: Default::default(),
            segment: 0,
            text: "Still running".into(),
            thinking: None,
            thinking_complete: false,
            at: Utc::now(),
            complete: false,
        };
        for limit in [None, Some(0), Some(1), Some(2), Some(3), Some(60)] {
            for before in [None, Some(1), Some(2), Some(4), Some(6)] {
                assert_eq!(
                    serde_json::to_value(transcript_page_ref(&all, limit, before)).unwrap(),
                    serde_json::to_value(transcript_page(all.clone(), limit, before)).unwrap(),
                );
            }
        }
    }

    /// Rows `(turn, seq)`, shaped like a thread whose middle turn ran
    /// thousands of subagent tools between two prompts.
    fn turn_entries(rows: &[(u128, EventSeq)]) -> Vec<TranscriptEntry> {
        rows.iter()
            .map(|&(turn, seq)| TranscriptEntry::Notice {
                turn_id: uuid::Uuid::from_u128(turn),
                seq,
                level: NoticeLevel::Info,
                text: format!("turn {turn} row {seq}"),
                at: Utc::now(),
                data: None,
                problem: None,
            })
            .collect()
    }

    fn walk(all: &[TranscriptEntry], limit: u32, whole_turns: bool) -> Vec<Vec<EventSeq>> {
        let (first, mut cursor) = transcript_page_ref_with(all, Some(limit), None, whole_turns);
        let mut pages = vec![first.iter().map(seq).collect::<Vec<_>>()];
        while let Some(before) = cursor {
            let (page, next) = transcript_page_ref_with(all, Some(limit), Some(before), whole_turns);
            assert!(next.is_none_or(|next| next < before), "cursor must move back");
            pages.push(page.iter().map(seq).collect());
            cursor = next;
        }
        pages
    }

    fn budget(turns: u32, max_rows: u32, max_bytes: u32) -> TranscriptPageBudget {
        TranscriptPageBudget { turns, max_rows, max_bytes }
    }

    #[test]
    fn budget_pages_stop_at_turns_rows_or_bytes_and_cover_every_row() {
        // Four turns of three rows, then nil-turn notices that never count as a turn.
        let rows: Vec<(u128, EventSeq)> = (0..12).map(|index| ((index / 3 + 1) as u128, index as EventSeq + 1)).collect();
        let mut all = turn_entries(&rows);
        all.extend(entries(&[13, 13]));
        let seqs = |page: &[TranscriptEntry]| page.iter().map(seq).collect::<Vec<_>>();
        let (page, cursor) = transcript_page_budget_ref(&all, budget(2, 500, u32::MAX), None);
        assert_eq!(seqs(&page), [7, 8, 9, 10, 11, 12, 13, 13]);
        assert_eq!(cursor, Some(7));
        let (page, cursor) = transcript_page_budget_ref(&all, budget(10, 4, u32::MAX), None);
        assert_eq!(seqs(&page), [11, 12, 13, 13], "the equal-sequence pair stays together");
        assert_eq!(cursor, Some(11));
        // Exactly the newest two rows: timestamps make row sizes differ by a few bytes.
        let two: usize = all[10..12].iter().map(transcript_entry_bytes).sum();
        let (page, _) = transcript_page_budget_ref(&all[..12], budget(10, 500, two as u32), None);
        assert_eq!(seqs(&page), [11, 12]);
        let (page, _) = transcript_page_budget_ref(&all, budget(1, 1, 1), None);
        assert_eq!(seqs(&page), [13, 13], "the newest group always fits");
        // Older pages walk back to the start without losing or repeating a row.
        let mut cursor = None;
        let mut collected = Vec::new();
        loop {
            let (page, next) = transcript_page_budget_ref(&all, budget(1, 500, u32::MAX), cursor);
            collected.splice(0..0, seqs(&page));
            match next {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        assert_eq!(collected, seqs(&all));
    }

    #[test]
    fn a_first_budget_page_keeps_unfinished_older_rows() {
        let mut all = turn_entries(&[(1, 1), (2, 2), (2, 3)]);
        all[0] = TranscriptEntry::Assistant {
            id: koko_protocol::MessageId::nil(),
            turn_id: TurnId::from_u128(1),
            seq: 1,
            origin: Default::default(),
            segment: 0,
            text: "Beginning of the live response".into(),
            thinking: None,
            thinking_complete: false,
            at: Utc::now(),
            complete: false,
        };
        let (page, cursor) = transcript_page_budget_ref(&all, budget(1, 500, u32::MAX), None);
        assert_eq!(page.iter().map(seq).collect::<Vec<_>>(), [1, 2, 3]);
        assert_eq!(cursor, Some(2));
        let (older, _) = transcript_page_budget_ref(&all, budget(1, 500, u32::MAX), Some(2));
        assert_eq!(older.iter().map(seq).collect::<Vec<_>>(), [1]);
    }

    #[test]
    fn whole_turn_pages_start_where_their_oldest_turn_starts() {
        let mut rows = vec![(1, 1), (1, 2), (1, 3)];
        rows.extend((4..=1_500).map(|seq| (2, seq)));
        rows.extend((1_501..=1_510).map(|seq| (3, seq)));
        let all = turn_entries(&rows);

        // The newest 120 rows reach into turn 2, so the first page completes it.
        let pages = walk(&all, 120, true);
        assert_eq!(pages.iter().map(|page| (page[0], page.len())).collect::<Vec<_>>(), [(4, 1_507), (1, 3)]);
        assert_eq!(in_order(pages), (1..=1_510).collect::<Vec<_>>());
        // A page that ends exactly at a turn boundary does not take the turn before it.
        let pages = walk(&all, 10, true);
        assert_eq!(pages.iter().map(|page| (page[0], page.len())).collect::<Vec<_>>(), [(1_501, 10), (4, 1_497), (1, 3)]);

        // Row pages still split the long turn; the default is unchanged.
        let rows_only = walk(&all, 120, false);
        assert_eq!(rows_only.len(), 13);
        assert_eq!(in_order(rows_only), (1..=1_510).collect::<Vec<_>>());
    }

    /// Pages arrive newest first; every row must appear exactly once.
    fn in_order(pages: Vec<Vec<EventSeq>>) -> Vec<EventSeq> {
        pages.into_iter().rev().flatten().collect()
    }

    #[test]
    fn whole_turn_pages_are_bounded_and_still_cover_every_row() {
        let longest = 120 + WHOLE_TURN_EXTRA_ENTRIES as EventSeq + 500;
        let mut rows = vec![(1, 1)];
        rows.extend((2..=longest + 1).map(|seq| (2, seq)));
        rows.extend([(3, longest + 2), (3, longest + 2), (3, longest + 3)]);
        let all = turn_entries(&rows);
        let pages = walk(&all, 3, true);
        assert!(pages.iter().all(|page| page.len() <= 3 + WHOLE_TURN_EXTRA_ENTRIES + 1));
        assert_eq!(pages[0], [longest + 2, longest + 2, longest + 3]);
        assert_eq!(pages.len(), 4, "the oversized turn takes two bounded pages");
        assert_eq!(pages[1].len(), 3 + WHOLE_TURN_EXTRA_ENTRIES);
        let mut expected = vec![1];
        expected.extend(2..=longest + 1);
        expected.extend([longest + 2, longest + 2, longest + 3]);
        assert_eq!(in_order(pages), expected);
    }

    #[test]
    fn whole_turn_pages_keep_equal_sequences_and_live_rows_and_match_unordered_input() {
        let mut all = turn_entries(&[(1, 1), (1, 2), (2, 2), (2, 3), (3, 4), (3, 5), (4, 6)]);
        all[0] = TranscriptEntry::Assistant {
            id: koko_protocol::MessageId::nil(),
            turn_id: uuid::Uuid::from_u128(1),
            seq: 1,
            origin: Default::default(),
            segment: 0,
            text: "Still running".into(),
            thinking: None,
            thinking_complete: false,
            at: Utc::now(),
            complete: false,
        };
        // Turn 2 begins at seq 2, which turn 1 shares: the cursor must not split it.
        let (page, cursor) = transcript_page_ref_with(&all, Some(1), Some(4), true);
        assert_eq!(page.iter().map(seq).collect::<Vec<_>>(), [2, 2, 3]);
        assert_eq!(cursor, Some(2));
        // The initial page still carries the unfinished older row.
        let (page, cursor) = transcript_page_ref_with(&all, Some(1), None, true);
        assert_eq!(page.iter().map(seq).collect::<Vec<_>>(), [1, 6]);
        assert_eq!(cursor, Some(6));
        // Unordered, but rows sharing a sequence keep their relative order
        // (the stable sort preserves it, and it decides turn adjacency).
        let mut shuffled = all.clone();
        shuffled.rotate_left(3);
        for before in [None, Some(2), Some(4), Some(6), Some(7)] {
            assert_eq!(
                serde_json::to_value(transcript_page_ref_with(&shuffled, Some(2), before, true)).unwrap(),
                serde_json::to_value(transcript_page_ref_with(&all, Some(2), before, true)).unwrap(),
                "before={before:?}",
            );
        }
    }
    #[test]
    fn an_opening_page_of_one_long_turn_carries_its_prompt_and_gap() {
        let mut rows = vec![TranscriptEntry::User {
            id: koko_protocol::MessageId::from_u128(9),
            turn_id: TurnId::from_u128(2),
            seq: 4,
            message: koko_protocol::UserMessage::text("start here"),
            at: Utc::now(),
            interaction_mode: Default::default(),
            pal_mentions: Vec::new(),
        }];
        rows.extend(turn_entries(&(5..=20).map(|seq| (2, seq)).collect::<Vec<_>>()));
        // The newest five rows are all of turn 2; its prompt is pulled in.
        let (page, cursor) = transcript_page_ref(&rows, Some(5), None);
        let (page, gap) = with_opening_prompt(&rows, page, cursor);
        assert_eq!(page.iter().map(seq).collect::<Vec<_>>(), [4, 16, 17, 18, 19, 20]);
        let gap = gap.expect("gap");
        assert_eq!((gap.after_seq, gap.before_seq, gap.skipped_rows), (4, 16, 11));
        assert_eq!(cursor, Some(16), "paging still fills the gap first");
        // Filling the gap with whole-turn paging repeats no row and reaches the prompt.
        let (older, next) = transcript_page_ref_with(&rows, Some(120), cursor, true);
        let mut seqs: Vec<_> = page.iter().chain(older.iter()).map(seq).collect();
        seqs.sort_unstable();
        seqs.dedup();
        assert_eq!(seqs, (4..=20).collect::<Vec<_>>());
        assert_eq!(next, None, "the whole turn is loaded, so no cursor remains");
    }

    #[test]
    fn a_single_huge_latest_turn_opens_on_its_tail_and_pages_back_exactly() {
        // One earlier prompt, then a latest turn of twenty thousand rows: the
        // shape of an agent that ran tools for hours in a single round.
        let mut rows = turn_entries(&[(1, 1)]);
        rows.push(TranscriptEntry::User {
            id: koko_protocol::MessageId::from_u128(9),
            turn_id: TurnId::from_u128(2),
            seq: 2,
            message: koko_protocol::UserMessage::text("start here"),
            at: Utc::now(),
            interaction_mode: Default::default(),
            pal_mentions: Vec::new(),
        });
        rows.extend(turn_entries(&(3..=20_002).map(|seq| (2, seq)).collect::<Vec<_>>()));
        let first_budget = budget(10, 500, 1024 * 1024);
        let (page, cursor) = transcript_page_budget_ref(&rows, first_budget, None);
        let (page, gap) = with_opening_prompt(&rows, page, cursor);
        assert_eq!(page.len(), 501, "the prompt plus a bounded tail");
        assert_eq!(seq(&page[0]), 2, "the turn opens on its prompt");
        assert_eq!(seq(page.last().expect("tail")), 20_002, "the newest row is never missing");
        assert_eq!(cursor, Some(19_503));
        let gap = gap.expect("gap");
        assert_eq!((gap.after_seq, gap.before_seq, gap.skipped_rows), (2, 19_503, 19_500));
        // Paging back by the same budget covers every older row exactly once,
        // each page bounded, the cursor always moving back.
        let mut collected: Vec<EventSeq> = Vec::new();
        let mut cursor = cursor;
        while let Some(before) = cursor {
            let (older, next) = transcript_page_budget_ref(&rows, first_budget, Some(before));
            assert!(older.len() <= 500, "older page rows stay bounded");
            assert!(
                older.iter().map(transcript_entry_bytes).sum::<usize>() <= 1024 * 1024,
                "older page bytes stay bounded"
            );
            assert!(next.is_none_or(|next| next < before), "cursor must move back");
            collected.splice(0..0, older.iter().map(seq));
            cursor = next;
        }
        assert_eq!(collected, (1..=19_502).collect::<Vec<_>>());

        // The same turn with large rows instead of many: the byte cap, not the
        // row cap, cuts the page, and the tail still lands.
        let mut large = vec![rows[1].clone()];
        for seq in 3..=202 {
            large.push(TranscriptEntry::Notice {
                turn_id: TurnId::from_u128(2),
                seq,
                level: NoticeLevel::Info,
                text: "x".repeat(20_000),
                at: Utc::now(),
                data: None,
                problem: None,
            });
        }
        let (page, cursor) = transcript_page_budget_ref(&large, first_budget, None);
        assert!(page.len() < 500, "bytes cut before rows");
        assert!(
            page.iter().map(transcript_entry_bytes).sum::<usize>() <= 1024 * 1024,
            "the page fits its byte budget"
        );
        assert_eq!(seq(page.last().expect("tail")), 202, "the newest large row is never missing");
        assert!(cursor.is_some_and(|cursor| cursor > 2), "the rest of the turn pages back");
    }

    #[test]
    fn a_notice_or_another_turn_after_the_long_turn_pulls_nothing_in() {
        let mut rows = vec![TranscriptEntry::User {
            id: koko_protocol::MessageId::from_u128(9),
            turn_id: TurnId::from_u128(2),
            seq: 1,
            message: koko_protocol::UserMessage::text("start here"),
            at: Utc::now(),
            interaction_mode: Default::default(),
            pal_mentions: Vec::new(),
        }];
        rows.extend(turn_entries(&(2..=20).map(|seq| (2, seq)).collect::<Vec<_>>()));
        for tail in [turn_entries(&[(0, 21)]), turn_entries(&[(3, 21)])] {
            let mut all = rows.clone();
            all.extend(tail);
            let (page, cursor) = transcript_page_ref(&all, Some(5), None);
            let (page, gap) = with_opening_prompt(&all, page, cursor);
            assert!(gap.is_none());
            assert_eq!(page.iter().map(seq).collect::<Vec<_>>(), [17, 18, 19, 20, 21]);
        }
        // A page that already starts at the prompt has no gap.
        let (page, cursor) = transcript_page_ref(&rows, Some(500), None);
        let (_, gap) = with_opening_prompt(&rows, page, cursor);
        assert!(gap.is_none());
    }
}
