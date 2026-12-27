use chrono::TimeZone as _;
use koko_protocol::{MemoryScope, MemoryType, PalLifecycleAction, PalsCreateParams};

use super::*;
use crate::pal_memory::MemoryToolContext;

fn at(text: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc)
}

fn jakarta() -> jiff::tz::TimeZone {
    jiff::tz::TimeZone::get("Asia/Jakarta").unwrap()
}

fn draft_json(skills: usize) -> String {
    let skills: Vec<serde_json::Value> = (0..skills)
        .map(|i| serde_json::json!({"slug": format!("method-{i}"), "name": format!("Method {i}"), "description": "When planning", "body": "1. Ask\n2. Do"}))
        .collect();
    serde_json::json!({
        "background": "A calm research partner who loves maps.",
        "conversationStyle": "Short replies; longer when asked.",
        "emoji": "🗺️",
        "greeting": "Hi!",
        "avatarPrompt": "a portrait",
        "skills": skills,
        "name": "Atlas",
        "description": "I help you find sources and keep notes tidy.",
    })
    .to_string()
}

// ---- drafts ----

#[test]
fn a_draft_parses_with_or_without_a_fence_and_drops_the_greeting() {
    let body = parse_draft(&draft_json(2)).unwrap();
    assert_eq!(body.name, "Atlas");
    assert_eq!(body.avatar, PalAvatar::Emoji { emoji: "🗺️".into() });
    assert_eq!(body.skills.len(), 2);
    assert_eq!(body.skills[0].steps, "1. Ask\n2. Do");
    let fenced = format!("```json\n{}\n```", draft_json(0));
    assert_eq!(parse_draft(&fenced).unwrap().name, "Atlas");
    let chatty = format!("Here is the draft:\n{}\nEnjoy.", draft_json(0));
    assert_eq!(parse_draft(&chatty).unwrap().background, "A calm research partner who loves maps.");
}

#[test]
fn a_draft_keeps_upstream_limits() {
    assert!(parse_draft(&draft_json(PAL_DRAFT_SKILLS_MAX)).is_ok());
    assert!(parse_draft(&draft_json(PAL_DRAFT_SKILLS_MAX + 1)).unwrap_err().contains("skills"));
    let huge = format!("{}{}", draft_json(0), " ".repeat(DRAFT_OUTPUT_MAX_CHARS));
    assert!(parse_draft(&huge).unwrap_err().contains("longer than"));
    let mut value: serde_json::Value = serde_json::from_str(&draft_json(1)).unwrap();
    value["background"] = "x".repeat(4_001).into();
    assert!(parse_draft(&value.to_string()).unwrap_err().contains("background"));
    let mut value: serde_json::Value = serde_json::from_str(&draft_json(1)).unwrap();
    value["skills"][0]["slug"] = "Bad Slug".into();
    assert!(parse_draft(&value.to_string()).unwrap_err().contains("kebab"));
    let mut value: serde_json::Value = serde_json::from_str(&draft_json(2)).unwrap();
    value["skills"][1]["slug"] = "method-0".into();
    assert!(parse_draft(&value.to_string()).unwrap_err().contains("twice"));
    let mut value: serde_json::Value = serde_json::from_str(&draft_json(0)).unwrap();
    value["name"] = "  ".into();
    assert!(parse_draft(&value.to_string()).is_err());
    assert!(parse_draft("not json").is_err());
}

#[test]
fn a_draft_falls_back_to_the_default_emoji() {
    let mut value: serde_json::Value = serde_json::from_str(&draft_json(0)).unwrap();
    value["emoji"] = "a map".into();
    assert_eq!(parse_draft(&value.to_string()).unwrap().avatar, PalAvatar::default());
}

#[test]
fn the_soul_and_names_follow_upstream() {
    assert_eq!(compose_soul("Bg", "Style", "Atlas", "Me"), "Bg\n\nStyle\n\nCurrent profile:\nAtlas\nMe");
    let taken = vec!["Atlas".to_owned(), "atlas 2".to_owned()];
    assert_eq!(available_name("Atlas", &taken), "Atlas 3");
    assert_eq!(available_name("Mira", &taken), "Mira");
    assert!(check_draft_request(" ", None).is_err());
    assert!(check_draft_request(&"x".repeat(PAL_DRAFT_DESCRIPTION_MAX_CHARS + 1), None).is_err());
    assert!(check_draft_request("A gardener", Some("Fern")).is_ok());
}

#[test]
fn the_draft_prompt_asks_for_no_greeting_and_an_emoji() {
    let prompt = draft_prompt("", "A patient tutor for Japanese");
    assert!(prompt.contains("Do not generate a greeting"));
    assert!(prompt.contains("emoji:"));
    assert!(prompt.contains("\"introduction\":\"A patient tutor for Japanese\""));
    assert!(!prompt.contains("avatarPrompt"));
}

fn body(name: &str) -> DraftBody {
    DraftBody { name: name.into(), ..parse_draft(&draft_json(1)).unwrap() }
}

#[test]
fn drafts_expire_after_an_hour_and_at_most_32_are_kept() {
    let cache = DraftCache::default();
    let now = at("2026-12-19T10:00:00Z");
    let first = cache.insert(now, body("A"));
    assert_eq!(first.expires_at, now + Duration::hours(1));
    assert!(cache.get(now + Duration::minutes(59), &first.draft_id).is_some());
    assert!(cache.get(now + Duration::minutes(61), &first.draft_id).is_none(), "expired");
    for i in 0..DRAFTS_KEPT {
        cache.insert(now + Duration::seconds(i as i64), body("B"));
    }
    assert_eq!(cache.len(), DRAFTS_KEPT);
    assert!(cache.get(now, &first.draft_id).is_none(), "the oldest goes first");
    // A later insert drops the expired ones.
    cache.insert(now + Duration::hours(2), body("C"));
    assert_eq!(cache.len(), 1);
}

#[test]
fn only_one_draft_generates_at_a_time() {
    let cache = DraftCache::default();
    let held = cache.start().unwrap();
    assert!(matches!(cache.start(), Err(PalError::Conflict(_))));
    drop(held);
    assert!(cache.start().is_ok());
}

struct Setup {
    _dir: crate::network::testutil::TempDir,
    service: PalService,
}

fn setup() -> Setup {
    let dir = crate::network::testutil::TempDir::new("pal-learning");
    let service = PalService::for_tests(koko_store::Store::open_in_memory().unwrap(), dir.path());
    Setup { _dir: dir, service }
}

#[test]
fn creating_with_a_draft_applies_its_soul_avatar_and_skills() {
    let s = setup();
    let draft = s.service.learning_runtime().drafts.insert(Utc::now(), parse_draft(&draft_json(2)).unwrap());
    let pal = s
        .service
        .create(PalsCreateParams { name: "Atlas Prime".into(), draft_id: Some(draft.draft_id.clone()), ..Default::default() })
        .unwrap();
    assert_eq!(pal.profile.description, "I help you find sources and keep notes tidy.");
    assert!(pal.profile.soul.starts_with("A calm research partner"));
    assert!(pal.profile.soul.ends_with("Current profile:\nAtlas Prime\nI help you find sources and keep notes tidy."));
    assert_eq!(pal.profile.avatar, PalAvatar::Emoji { emoji: "🗺️".into() });
    let skill = std::fs::read_to_string(s.service.home(pal.id).join("skills/method-1/SKILL.md")).unwrap();
    assert!(skill.starts_with("---\nname: Method 1\ndescription: When planning\n---\n\n1. Ask"));
    let names: Vec<String> = super::super::folder::own_skills(&s.service.home(pal.id)).into_iter().map(|skill| skill.name).collect();
    assert_eq!(names, ["Method 0", "Method 1"]);
    // A draft applies once.
    let again = s.service.create(PalsCreateParams { name: "Other".into(), draft_id: Some(draft.draft_id), ..Default::default() });
    assert!(matches!(again, Err(PalError::Invalid(_))));
}

// ---- the nightly review ----

fn candidate(row: LearningRow) -> ReviewCandidate {
    ReviewCandidate { status: PalStatus::Active, memory_enabled: true, created_at: at("2026-12-01T00:00:00Z"), row }
}

#[test]
fn the_review_runs_only_at_night_in_the_users_time_zone() {
    let zone = jakarta();
    // 03:29 and 07:00 in Jakarta (UTC+7) are outside; 03:30 and 06:59 are inside.
    assert_eq!(night_day(at("2026-12-18T20:29:00Z"), &zone), None);
    assert_eq!(night_day(at("2026-12-18T20:30:00Z"), &zone).as_deref(), Some("2026-12-19"));
    assert_eq!(night_day(at("2026-12-18T23:59:00Z"), &zone).as_deref(), Some("2026-12-19"));
    assert_eq!(night_day(at("2026-12-19T00:00:00Z"), &zone), None);
    let utc = jiff::tz::TimeZone::UTC;
    assert_eq!(night_day(at("2026-12-18T20:30:00Z"), &utc), None, "20:30 is not night in UTC");
}

#[test]
fn the_review_check_runs_once_a_day_and_never_while_paused_or_without_memory() {
    let zone = jakarta();
    let night = at("2026-12-18T21:00:00Z");
    let check = review_check(night, &zone, &candidate(LearningRow::default()));
    assert!(matches!(&check, ReviewCheck::Evaluate { day, .. } if day == "2026-12-19"));
    let checked = LearningRow { checked_day: Some("2026-12-19".into()), ..Default::default() };
    assert_eq!(review_check(night, &zone, &candidate(checked)), ReviewCheck::NotNow("already looked at today"));
    let next_night = at("2026-12-19T21:00:00Z");
    let checked = LearningRow { checked_day: Some("2026-12-19".into()), ..Default::default() };
    assert!(matches!(review_check(next_night, &zone, &candidate(checked)), ReviewCheck::Evaluate { .. }));
    // A manual review earlier the same local day (02:00 in Jakarta) counts.
    let manual = LearningRow {
        last_review: Some(PalLearningRun {
            outcome: PalLearningOutcome::Updated,
            ..started_run(PalLearningJob::Review, at("2026-12-19T19:00:00Z"), true)
        }),
        ..Default::default()
    };
    assert_eq!(review_check(next_night, &zone, &candidate(manual)), ReviewCheck::NotNow("a review already ran today"));
    let mut paused = candidate(LearningRow::default());
    paused.status = PalStatus::Paused;
    assert_eq!(review_check(night, &zone, &paused), ReviewCheck::NotNow("the Pal is not active"));
    let mut forgetful = candidate(LearningRow::default());
    forgetful.memory_enabled = false;
    assert_eq!(review_check(night, &zone, &forgetful), ReviewCheck::NotNow("memory is off"));
    let off = LearningRow { nightly_review: Some(false), ..Default::default() };
    assert_eq!(review_check(night, &zone, &candidate(off)), ReviewCheck::NotNow("the nightly review is off"));
    assert_eq!(review_check(at("2026-12-19T05:00:00Z"), &zone, &candidate(LearningRow::default())), ReviewCheck::NotNow("it is not night"));
}

#[test]
fn a_stale_running_review_does_not_block_the_next() {
    let zone = jakarta();
    let mut run = Some(started_run(PalLearningJob::Review, at("2026-12-17T21:00:00Z"), false));
    let row = LearningRow { last_review: run.clone(), ..Default::default() };
    assert_eq!(
        review_check(at("2026-12-18T21:00:00Z"), &zone, &candidate(row)),
        ReviewCheck::NotNow("the previous review is still running")
    );
    settle_stale(&mut run, true);
    assert_eq!(run.as_ref().map(|run| run.outcome), Some(PalLearningOutcome::Running), "still running");
    settle_stale(&mut run, false);
    assert_eq!(run.as_ref().map(|run| run.outcome), Some(PalLearningOutcome::Failed));
    let row = LearningRow { last_review: run, ..Default::default() };
    assert!(matches!(review_check(at("2026-12-18T21:00:00Z"), &zone, &candidate(row)), ReviewCheck::Evaluate { .. }));
}

#[test]
fn the_review_counts_from_the_last_review_or_the_pals_creation() {
    let now = at("2026-12-19T21:00:00Z");
    assert_eq!(messages_since(now, &candidate(LearningRow::default())), at("2026-12-01T00:00:00Z"));
    let reviewed =
        LearningRow { reviewed_at: Some(at("2026-12-18T21:00:00Z")), files_since: Some(at("2026-12-18T21:10:00Z")), ..Default::default() };
    assert_eq!(messages_since(now, &candidate(reviewed.clone())), at("2026-12-18T21:00:00Z"));
    assert_eq!(files_baseline(&reviewed), Some(at("2026-12-18T21:10:00Z")));
    let mut fresh = candidate(LearningRow::default());
    fresh.created_at = now + Duration::hours(1);
    assert_eq!(messages_since(now, &fresh), now - Duration::days(1), "a clock moved back falls back to a day");
}

#[test]
fn the_review_thresholds_match_upstream() {
    let now = at("2026-12-19T21:00:00Z");
    let since = at("2026-12-18T21:00:00Z");
    let never = LearningRow::default();
    assert!(matches!(review_decision(now, &never, since, 20, &[]), ReviewDecision::Run(_)));
    let ReviewDecision::Skip(reason) = review_decision(now, &never, since, 19, &[]) else { panic!("19 messages skip") };
    assert!(reason.starts_with("Only 19/20 human messages since 2026-12-18T21:00:00.000Z"));
    // Changed files run a first review at once, then at most weekly.
    let changed = vec!["memories/feedback_short.md".to_owned()];
    assert!(matches!(review_decision(now, &never, since, 0, &changed), ReviewDecision::Run(_)));
    let recent = LearningRow { reviewed_at: Some(now - Duration::days(6)), ..Default::default() };
    let ReviewDecision::Skip(reason) = review_decision(now, &recent, since, 3, &changed) else { panic!("waits a week") };
    assert!(reason.contains("waits until a week after the last one"));
    let week = LearningRow { reviewed_at: Some(now - Duration::days(7)), ..Default::default() };
    let ReviewDecision::Run(context) = review_decision(now, &week, since, 0, &changed) else { panic!("a week passed") };
    assert!(context.starts_with("Review conversations since 2026-12-18T21:00:00.000Z.\nMemory and skill files changed"));
    assert!(context.ends_with("memories/feedback_short.md"));
}

#[test]
fn the_review_context_lists_forty_changed_files() {
    let changed: Vec<String> = (0..45).map(|i| format!("skills/s{i}/SKILL.md")).collect();
    let context = review_context(at("2026-12-18T21:00:00Z"), &changed);
    assert!(context.contains("skills/s39/SKILL.md") && !context.contains("skills/s40/SKILL.md"));
    assert!(context.ends_with("…and 5 more"));
}

#[test]
fn the_review_prompt_names_the_tools_and_conversations() {
    let thread = uuid::Uuid::now_v7();
    let pal = uuid::Uuid::now_v7();
    let prompt = review_prompt(
        "Mira",
        pal,
        "/home/pals/mira",
        "Review conversations since X.",
        &[Conversation { thread_id: thread, label: "main conversation" }],
    );
    assert!(prompt.starts_with(&format!("Review Mira's conversations since the last completed review (Pal id {pal}).")));
    assert!(prompt.contains("`koko_memory`") && prompt.contains("never widen a rule while merging"));
    assert!(prompt.contains("do not invent a skill just because a review ran"));
    assert!(prompt.contains(&format!("`{thread}` (main conversation)")));
}

#[test]
fn skill_changes_are_walked_after_a_watermark() {
    let s = setup();
    let pal = s.service.create(PalsCreateParams { name: "Mira".into(), ..Default::default() }).unwrap();
    let home = s.service.home(pal.id);
    std::fs::create_dir_all(home.join("skills/notes/.hidden")).unwrap();
    std::fs::create_dir_all(home.join("skills/notes/node_modules")).unwrap();
    std::fs::write(home.join("skills/notes/SKILL.md"), "---\nname: Notes\n---\n").unwrap();
    std::fs::write(home.join("skills/notes/node_modules/x.js"), "").unwrap();
    std::fs::write(home.join("skills/notes/.hidden/y.md"), "").unwrap();
    assert_eq!(changed_skill_files(&home, None), ["skills/notes/SKILL.md"]);
    assert!(changed_skill_files(&home, Some(Utc::now() + Duration::hours(1))).is_empty());
    assert_eq!(changed_skill_files(&home, Some(Utc::now() - Duration::hours(1))), ["skills/notes/SKILL.md"]);
}

#[test]
fn learning_switches_persist_and_default_on() {
    let s = setup();
    let pal = s.service.create(PalsCreateParams { name: "Mira".into(), ..Default::default() }).unwrap();
    let state = s.service.learning_state(pal.id).unwrap();
    assert!(state.nightly_review && state.weekly_tidy && state.memory_enabled && !state.running);
    let state =
        s.service.set_learning(PalsLearningSetParams { pal_id: pal.id, nightly_review: Some(false), weekly_tidy: Some(false) }).unwrap();
    assert!(!state.nightly_review && !state.weekly_tidy);
    let row = s.service.learning_row(pal.id).unwrap();
    assert_eq!(row.nightly_review, Some(false));
    assert!(s.service.learning_state(uuid::Uuid::now_v7()).is_err());
    let _ = PalLifecycleAction::Pause;
}

#[test]
fn one_run_per_pal_at_a_time() {
    let runtime = LearningRuntime::default();
    let pal = uuid::Uuid::now_v7();
    let held = runtime.claim(pal).unwrap();
    assert!(runtime.claim(pal).is_none() && runtime.is_running(pal));
    drop(held);
    assert!(!runtime.is_running(pal) && runtime.claim(pal).is_some());
    let tidy = runtime.claim_tidy().unwrap();
    assert!(runtime.claim_tidy().is_none());
    drop(tidy);
    assert!(runtime.claim_tidy().is_some());
}

// ---- the weekly tidy ----

fn tidy_pal(name: &str) -> TidyPal {
    TidyPal {
        pal_id: uuid::Uuid::now_v7(),
        name: name.into(),
        memory_enabled: true,
        human_messages: 0,
        messages_since: at("2026-12-05T00:00:00Z"),
        changed_memory: Vec::new(),
        changed_skills: Vec::new(),
        core_index_bytes: 100,
        core_preview: String::new(),
        conversations: Vec::new(),
        reviewed_at: Some(at("2026-12-15T00:00:00Z")),
    }
}

#[test]
fn tidy_candidates_follow_the_backlog_rules_and_take_four() {
    let now = at("2026-12-19T00:00:00Z");
    let quiet = tidy_pal("Quiet");
    let chatty = TidyPal { human_messages: 30, ..tidy_pal("Chatty") };
    let almost = TidyPal { human_messages: 29, ..tidy_pal("Almost") };
    // Changed memory waits 14 days after the last tidy unless the index is too big.
    let recent_edit = TidyPal { changed_memory: vec!["memories/a.md".into()], ..tidy_pal("Recent") };
    let old_edit = TidyPal { changed_memory: vec!["memories/a.md".into()], reviewed_at: Some(now - Duration::days(14)), ..tidy_pal("Old") };
    let big = TidyPal { core_index_bytes: 2_049, ..tidy_pal("Big") };
    let forgetful = TidyPal { memory_enabled: false, human_messages: 100, ..tidy_pal("Forgetful") };
    let skills_only =
        TidyPal { memory_enabled: false, changed_skills: vec!["skills/x/SKILL.md".into()], reviewed_at: None, ..tidy_pal("Skills") };
    let pals = vec![quiet, chatty, almost, recent_edit, old_edit, big, forgetful, skills_only];
    let (chosen, omitted) = tidy_candidates(now, &pals, false);
    let names: Vec<&str> = chosen.iter().map(|pal| pal.name.as_str()).collect();
    // Urgency: Chatty 60, Big 40, Old 5, Skills 4.
    assert_eq!(names, ["Chatty", "Big", "Old", "Skills"]);
    assert_eq!(omitted, 0);
    let many: Vec<TidyPal> = (0..6).map(|i| TidyPal { human_messages: 30 + i, ..tidy_pal(&format!("P{i}")) }).collect();
    let (chosen, omitted) = tidy_candidates(now, &many, false);
    assert_eq!(chosen.len(), TIDY_MAX_PALS_PER_RUN);
    assert_eq!(omitted, 2);
    assert_eq!(chosen[0].name, "P5");
    let (chosen, _) = tidy_candidates(now, &[tidy_pal("Quiet")], true);
    assert_eq!(chosen.len(), 1, "a manual pass takes every Pal");
}

#[test]
fn the_tidy_is_due_weekly_with_backoff_and_a_six_hour_check() {
    let started = at("2026-12-19T00:00:00Z");
    let now = started + Duration::minutes(10);
    assert!(!tidy_due(started + Duration::minutes(4), started, &TidyState::default()), "five minutes after start");
    assert!(tidy_due(now, started, &TidyState::default()));
    assert!(!tidy_due(now, started, &TidyState { enabled: Some(false), ..Default::default() }));
    assert!(!tidy_due(now, started, &TidyState { last_run_at: Some(now - Duration::days(6)), ..Default::default() }));
    assert!(tidy_due(now, started, &TidyState { last_run_at: Some(now - Duration::days(7)), ..Default::default() }));
    assert!(!tidy_due(now, started, &TidyState { last_error_at: Some(now - Duration::hours(5)), ..Default::default() }));
    assert!(!tidy_due(now, started, &TidyState { checked_at: Some(now - Duration::hours(5)), ..Default::default() }));
    assert!(tidy_due(now, started, &TidyState { checked_at: Some(now - Duration::hours(6)), ..Default::default() }));
    let baseline = TidyState { baseline_at: Some(now - Duration::days(14)), ..Default::default() };
    assert_eq!(tidy_messages_since(now, &baseline, None), now - Duration::days(14));
    assert_eq!(tidy_messages_since(now, &baseline, Some(now - Duration::days(2))), now - Duration::days(2));
}

#[test]
fn the_tidy_prompt_keeps_upstream_rules() {
    let pal = TidyPal { human_messages: 31, changed_memory: vec!["memories/feedback_a.md".into()], ..tidy_pal("Mira") };
    let other = uuid::Uuid::now_v7();
    let outlines =
        vec![(pal.pal_id, "Mira".to_owned(), "self".to_owned()), (other, "Atlas".to_owned(), "# Memory Index\n\n## user".to_owned())];
    let prompt = tidy_prompt(&pal, "/pals/mira", 2, &outlines);
    assert!(prompt.starts_with("# Unified Memory & Skill Tidy (Restrained Maintenance Pass)"));
    assert!(prompt.contains("**Do NOT invent new skills** just because this pass ran."));
    assert!(prompt.contains("Never widen a rule while merging."));
    assert!(prompt.contains("output `NO_CHANGES` and stop"));
    assert!(prompt.contains(&format!("### Mira (Pal id: {})", pal.pal_id)));
    assert!(prompt.contains("- human_messages_since_2026-12-05T00:00:00.000Z: 31"));
    assert!(prompt.contains("- changed_memory_entries: memories/feedback_a.md"));
    assert!(prompt.contains("_(2 additional Pal(s) deferred"));
    assert!(prompt.contains(&format!("- **Atlas** ({other}): # Memory Index ## user")));
    assert!(!prompt.contains("- **Mira**"), "its own outline is not a reference");
    assert!(says_no_changes("NO_CHANGES") && says_no_changes("no_changes, all tidy") && says_no_changes(""));
    assert!(!says_no_changes("Merged two entries."));
}

#[test]
fn memory_changes_show_as_new_material() {
    let s = setup();
    let pal = s.service.create(PalsCreateParams { name: "Mira".into(), ..Default::default() }).unwrap();
    let before = Utc::now() - Duration::seconds(1);
    let ctx = MemoryToolContext::owner(pal.id, uuid::Uuid::now_v7());
    s.service
        .memory()
        .execute_tool(
            &ctx,
            serde_json::json!({"action": "write", "type": "feedback", "name": "short", "title": "Short answers", "description": "Keep answers short", "body": "They like short answers."}),
        )
        .unwrap();
    let entries = s.service.memory().list(MemoryScope::Pal { pal_id: pal.id }).unwrap();
    assert!(entries.iter().any(|entry| entry.kind == MemoryType::Feedback && entry.updated_at > before));
    let _ = Utc.timestamp_opt(0, 0);
}
