//! How much of the last seven days each machine was online, sampled from heartbeats (`MachineCard::online_ratio_7d`).
//!
//! The week is cut into 15-minute slots. A machine's slot is marked when this daemon saw it online then: a
//! peer on a heartbeat of its live link ([`super::peers::touch_seen`]), this machine on every pass of the
//! network worker. A peer's ratio counts only the slots this daemon was running for, so a laptop that was
//! closed does not make the always-on machine look offline. Each machine keeps one 84-byte bitmap in
//! `meta`; at most [`MAX_MACHINES`] are kept.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use koko_store::Store;
use serde::{Deserialize, Serialize};

const KEY: &str = "network.online.v1";
const SLOT_SECONDS: i64 = 15 * 60;
/// Seven days of slots.
pub const SLOTS: i64 = 7 * 24 * 4;
/// A ratio needs a day of samples.
const MIN_SPAN: i64 = 24 * 4;
const MAX_MACHINES: usize = 64;

static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Track {
    /// The newest marked slot.
    last: i64,
    /// The first slot this machine was ever marked in.
    since: i64,
    /// Bit `i` of the hex bitmap: slot `last - i` was marked.
    bits: String,
}

impl Track {
    fn bitmap(&self) -> Vec<u8> {
        let mut bytes: Vec<u8> =
            (0..self.bits.len() / 2).filter_map(|i| u8::from_str_radix(self.bits.get(i * 2..i * 2 + 2)?, 16).ok()).collect();
        bytes.resize((SLOTS as usize).div_ceil(8), 0);
        bytes
    }

    fn set_bitmap(&mut self, bytes: &[u8]) {
        self.bits = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    }

    fn marked(&self, slot: i64) -> bool {
        let age = self.last - slot;
        if !(0..SLOTS).contains(&age) {
            return false;
        }
        let bytes = self.bitmap();
        bytes[(age / 8) as usize] & (1 << (age % 8)) != 0
    }

    /// Mark `slot`; returns whether that changed anything.
    fn mark(&mut self, slot: i64) -> bool {
        if self.bits.is_empty() {
            *self = Track { last: slot, since: slot, bits: String::new() };
            let mut bytes = self.bitmap();
            bytes[0] = 1;
            self.set_bitmap(&bytes);
            return true;
        }
        if slot < self.last - SLOTS + 1 || self.marked(slot) {
            return false;
        }
        let mut bytes = self.bitmap();
        if slot > self.last {
            let shift = (slot - self.last).min(SLOTS) as usize;
            let mut shifted = vec![0u8; bytes.len()];
            for age in 0..(SLOTS as usize).saturating_sub(shift) {
                if bytes[age / 8] & (1 << (age % 8)) != 0 {
                    let to = age + shift;
                    shifted[to / 8] |= 1 << (to % 8);
                }
            }
            bytes = shifted;
            self.last = slot;
        }
        let age = (self.last - slot) as usize;
        bytes[age / 8] |= 1 << (age % 8);
        self.set_bitmap(&bytes);
        true
    }
}

fn slot_of(at: DateTime<Utc>) -> i64 {
    at.timestamp().div_euclid(SLOT_SECONDS)
}

fn read(store: &Store) -> BTreeMap<String, Track> {
    store.meta_get(KEY).ok().flatten().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

/// `machine_id` was online at `at`. Writes only when the slot was not marked yet.
pub fn mark(store: &Store, machine_id: &str, at: DateTime<Utc>) {
    let _held = LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let mut tracks = read(store);
    if !tracks.contains_key(machine_id) && tracks.len() >= MAX_MACHINES {
        // Make room by forgetting the machine seen longest ago.
        if let Some(oldest) = tracks.iter().min_by_key(|(_, track)| track.last).map(|(id, _)| id.clone()) {
            tracks.remove(&oldest);
        }
    }
    if tracks.entry(machine_id.to_string()).or_default().mark(slot_of(at))
        && let Ok(text) = serde_json::to_string(&tracks)
    {
        let _ = store.meta_set(KEY, &text);
    }
}

/// Forget a machine (it left the network).
pub fn forget(store: &Store, machine_id: &str) {
    let _held = LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let mut tracks = read(store);
    if tracks.remove(machine_id).is_some()
        && let Ok(text) = serde_json::to_string(&tracks)
    {
        let _ = store.meta_set(KEY, &text);
    }
}

/// The share of the last seven days `machine_id` was online, as `self_id` (this daemon) saw it. `None`
/// until this daemon has a day of samples.
pub fn ratio(store: &Store, machine_id: &str, self_id: &str, now: DateTime<Utc>) -> Option<f32> {
    let tracks = read(store);
    ratio_of(&tracks, machine_id, self_id, slot_of(now))
}

/// Slots in one day.
const DAY_SLOTS: i64 = 24 * 4;
/// A day is evidence when this daemon watched at least half of it.
const MIN_OBSERVED_SLOTS: i64 = DAY_SLOTS / 2;
/// A watched day is "low" when the machine was online for less than 22 of its 24 hours, in the
/// watched share: it missed more than a twelfth of the slots this daemon saw.
const LOW_MISS_DIVISOR: i64 = 12;
/// Low days needed before the label sticks: a couple of days, not one bad night.
const MIN_LOW_DAYS: usize = 2;

/// Whether `machine_id` is learned often-offline: online less than about 22 hours on most of the
/// recent days this daemon watched (`MachineCard::often_offline`). Complete days only, so today
/// never counts half-way; the label clears on its own once up days outnumber low ones.
pub fn often_offline(store: &Store, machine_id: &str, self_id: &str, now: DateTime<Utc>) -> bool {
    let tracks = read(store);
    often_offline_of(&tracks, machine_id, self_id, slot_of(now))
}

fn often_offline_of(tracks: &BTreeMap<String, Track>, machine_id: &str, self_id: &str, now: i64) -> bool {
    if machine_id == self_id {
        return false;
    }
    let Some(me) = tracks.get(self_id) else { return false };
    let theirs = tracks.get(machine_id);
    let today = now.div_euclid(DAY_SLOTS);
    let mut evidence = 0usize;
    let mut low = 0usize;
    // The complete days inside the week window, newest first.
    for day in (today - 7..today).rev() {
        let first = day * DAY_SLOTS;
        if first < now - SLOTS + 1 {
            break;
        }
        let mut observed = 0i64;
        let mut online = 0i64;
        for slot in first..first + DAY_SLOTS {
            if me.marked(slot) {
                observed += 1;
                if theirs.is_some_and(|track| track.marked(slot)) {
                    online += 1;
                }
            }
        }
        if observed < MIN_OBSERVED_SLOTS {
            continue;
        }
        evidence += 1;
        if observed - online > observed / LOW_MISS_DIVISOR {
            low += 1;
        }
    }
    low >= MIN_LOW_DAYS && low * 2 > evidence
}

fn ratio_of(tracks: &BTreeMap<String, Track>, machine_id: &str, self_id: &str, now: i64) -> Option<f32> {
    let me = tracks.get(self_id)?;
    let first = me.since.max(now - SLOTS + 1);
    let span = now - first + 1;
    if span < MIN_SPAN {
        return None;
    }
    let mine: Vec<i64> = (first..=now).filter(|slot| me.marked(*slot)).collect();
    if machine_id == self_id {
        return Some(mine.len() as f32 / span as f32);
    }
    if mine.is_empty() {
        return None;
    }
    let theirs = tracks.get(machine_id);
    let both = mine.iter().filter(|slot| theirs.is_some_and(|track| track.marked(**slot))).count();
    Some(both as f32 / mine.len() as f32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marking_shifts_the_window_and_counts_once_per_slot() {
        let mut track = Track::default();
        assert!(track.mark(100));
        assert!(!track.mark(100));
        assert!(track.mark(101));
        assert!(track.mark(99));
        assert!(track.marked(99) && track.marked(100) && track.marked(101));
        assert!(!track.mark(101 - SLOTS), "older than the window");
        assert!(track.mark(101 + SLOTS - 1));
        assert!(!track.marked(100), "shifted out of the week");
        assert!(track.marked(101));
        assert_eq!(track.bitmap().len(), 84);
    }

    #[test]
    fn ratios_need_a_day_and_count_peers_only_while_this_daemon_ran() {
        let mut tracks = BTreeMap::new();
        let start = 10_000;
        let me = tracks.entry("me".to_string()).or_insert_with(Track::default);
        // This daemon ran the first half of every 4-slot block for two days.
        for slot in start..start + 2 * MIN_SPAN {
            if slot % 4 < 2 {
                me.mark(slot);
            }
        }
        let peer = tracks.entry("vps".to_string()).or_insert_with(Track::default);
        for slot in start..start + 2 * MIN_SPAN {
            peer.mark(slot);
        }
        let laptop = tracks.entry("laptop".to_string()).or_insert_with(Track::default);
        for slot in start..start + 2 * MIN_SPAN {
            if slot % 8 == 0 {
                laptop.mark(slot);
            }
        }
        let now = start + 2 * MIN_SPAN - 1;
        assert!((ratio_of(&tracks, "me", "me", now).unwrap() - 0.5).abs() < 0.01);
        assert_eq!(ratio_of(&tracks, "vps", "me", now), Some(1.0), "always on while this daemon looked");
        assert!((ratio_of(&tracks, "laptop", "me", now).unwrap() - 0.25).abs() < 0.01);
        assert_eq!(ratio_of(&tracks, "unknown", "me", now), Some(0.0));
        assert_eq!(ratio_of(&tracks, "vps", "me", start + 10), None, "under a day of samples");
    }

    /// Tracks where this daemon watched every slot of `days` complete days ending yesterday, and
    /// each named machine was online for the given share of each day. `now` is midday today.
    fn watched(days: i64, shares: &[(&str, &[f64])]) -> (BTreeMap<String, Track>, i64) {
        let today = 40_000; // an arbitrary day number; slots are day * DAY_SLOTS
        let mut tracks = BTreeMap::new();
        let me = tracks.entry("me".to_string()).or_insert_with(Track::default);
        for slot in (today - days) * DAY_SLOTS..today * DAY_SLOTS {
            me.mark(slot);
        }
        for (id, per_day) in shares {
            let track = tracks.entry(id.to_string()).or_insert_with(Track::default);
            for (index, share) in per_day.iter().enumerate() {
                let day = today - days + index as i64;
                let online = (DAY_SLOTS as f64 * share) as i64;
                for slot in day * DAY_SLOTS..day * DAY_SLOTS + online {
                    track.mark(slot);
                }
            }
        }
        (tracks, today * DAY_SLOTS + DAY_SLOTS / 2)
    }

    #[test]
    fn often_offline_needs_a_couple_of_low_days_and_clears_after_sustained_uptime() {
        // A laptop up 10 hours a day for four days: learned.
        let (tracks, now) = watched(4, &[("laptop", &[0.42, 0.42, 0.42, 0.42])]);
        assert!(often_offline_of(&tracks, "laptop", "me", now));
        // One low day is a bad night, not a pattern.
        let (tracks, now) = watched(3, &[("laptop", &[1.0, 1.0, 0.42])]);
        assert!(!often_offline_of(&tracks, "laptop", "me", now));
        // Low days that stop being the majority clear the label: two low, then three full days.
        let (tracks, now) = watched(5, &[("laptop", &[0.42, 0.42, 1.0, 1.0, 1.0])]);
        assert!(!often_offline_of(&tracks, "laptop", "me", now), "sustained uptime clears it");
        // 23 hours a day is not often offline; 21 is.
        let (tracks, now) = watched(3, &[("a", &[23.0 / 24.0; 3]), ("b", &[21.0 / 24.0; 3])]);
        assert!(!often_offline_of(&tracks, "a", "me", now));
        assert!(often_offline_of(&tracks, "b", "me", now));
        // This daemon never labels itself, and a machine it never saw needs watched days first.
        assert!(!often_offline_of(&tracks, "me", "me", now));
        let (tracks, now) = watched(1, &[("laptop", &[0.1])]);
        assert!(!often_offline_of(&tracks, "laptop", "me", now), "one day is not a couple of days");
        assert!(!often_offline_of(&tracks, "ghost", "me", now));
    }
}
