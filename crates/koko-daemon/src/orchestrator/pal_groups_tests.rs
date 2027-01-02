// Included into the parent fixture module: Pal group chats (`pal_groups.rs`, #248).

fn group_with(
    fixture: &Fixture,
    names: &[&str],
    reply_mode: koko_protocol::PalGroupReplyMode,
) -> (koko_protocol::PalGroup, Vec<koko_protocol::Pal>) {
    let pals: Vec<koko_protocol::Pal> = names.iter().map(|name| codex_pal(fixture, name)).collect();
    let group = fixture
        .orchestrator
        .pals()
        .group_create(koko_protocol::PalGroupsCreateParams {
            name: "Team".into(),
            pal_ids: pals.iter().map(|pal| pal.id).collect(),
            reply_mode: Some(reply_mode),
            ..Default::default()
        })
        .unwrap();
    (group, pals)
}

fn group_send(text: &str, group_id: koko_protocol::PalGroupId) -> koko_protocol::PalGroupsSendParams {
    koko_protocol::PalGroupsSendParams { group_id, text: text.into(), ..Default::default() }
}

fn timeline(fixture: &Fixture, group_id: koko_protocol::PalGroupId) -> Vec<koko_protocol::PalGroupMessage> {
    fixture
        .orchestrator
        .pals()
        .group_messages(&koko_protocol::PalGroupsMessagesParams { group_id, before_seq: None, after_seq: None, limit: None })
        .unwrap()
        .messages
}

#[tokio::test]
async fn a_message_without_mentions_in_a_mentioned_only_group_starts_no_round() {
    let fixture = Fixture::new();
    let (group, _) = group_with(&fixture, &["Mira", "Nova"], koko_protocol::PalGroupReplyMode::Mentioned);
    let posted = fixture.orchestrator.pal_group_send(group_send("  hello there  ", group.id)).await.unwrap();
    assert_eq!((posted.seq, posted.text.as_str()), (1, "hello there"));
    assert!(fixture.orchestrator.pals().group_get(group.id).unwrap().round.is_none());
    // A bare broadcast lists nobody either.
    fixture.orchestrator.pal_group_send(group_send("@everyone ping", group.id)).await.unwrap();
    let all = timeline(&fixture, group.id);
    assert!(all[1].mention_all && all[1].mentions.is_empty());
    assert!(fixture.orchestrator.pals().group_get(group.id).unwrap().round.is_none());
    assert!(fixture.orchestrator.pal_group_send(group_send("   ", group.id)).await.is_err());
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn mentioning_an_inactive_pal_posts_a_notice_instead_of_a_reply() {
    let fixture = Fixture::new();
    let (group, pals) = group_with(&fixture, &["Mira", "Nova"], koko_protocol::PalGroupReplyMode::All);
    let mut members = group.members.clone();
    members[1].status = koko_protocol::PalGroupMemberStatus::Inactive;
    fixture
        .orchestrator
        .pal_group_update(koko_protocol::PalGroupsUpdateParams {
            group_id: group.id,
            name: None,
            reply_mode: None,
            speaking_mode: None,
            group_prompt: None,
            members: Some(members),
            ..Default::default()
        })
        .await
        .unwrap();
    fixture.orchestrator.pal_group_send(group_send("@Nova are you there?", group.id)).await.unwrap();
    let all = timeline(&fixture, group.id);
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].mentions, vec![pals[1].id]);
    assert_eq!(all[1].kind, koko_protocol::PalGroupMessageKind::Notice);
    assert_eq!(all[1].notice, Some(koko_protocol::PalGroupNotice::MemberUnavailable));
    assert_eq!(all[1].author, koko_protocol::PalGroupAuthor::Pal { pal_id: pals[1].id });
    assert!(fixture.orchestrator.pals().group_get(group.id).unwrap().round.is_none(), "nobody active was mentioned");
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn continue_needs_a_finished_round_and_stop_is_always_safe() {
    let fixture = Fixture::new();
    let (group, _) = group_with(&fixture, &["Mira"], koko_protocol::PalGroupReplyMode::Mentioned);
    let refused = fixture.orchestrator.pal_group_continue(group.id).await.unwrap_err();
    assert!(refused.to_string().contains("no discussion to continue"));
    assert!(fixture.orchestrator.pal_group_stop(group.id).await.unwrap().round.is_none());
    fixture.orchestrator.pal_group_delete(group.id).await.unwrap();
    assert!(fixture.orchestrator.pals().group_get(group.id).is_err());
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_group_conversation_gets_the_persona_without_the_about_you_index_and_with_group_rules() {
    let fixture = Fixture::new();
    let (group, pals) = group_with(&fixture, &["Mira"], koko_protocol::PalGroupReplyMode::All);
    fixture
        .orchestrator
        .pal_group_update(koko_protocol::PalGroupsUpdateParams {
            group_id: group.id,
            name: None,
            reply_mode: None,
            speaking_mode: None,
            group_prompt: Some("Keep answers under three lines.".into()),
            members: None,
            ..Default::default()
        })
        .await
        .unwrap();
    let row = fixture.orchestrator.pals().group_row(group.id).unwrap();
    let lane = fixture.orchestrator.pal_group_lane(&row, &row.members[0]).await.unwrap();
    let thread = fixture.store.thread_get(lane).unwrap().unwrap();
    assert_eq!(thread.project_id, FREE_CHAT_PROJECT_ID);
    assert_eq!(thread.title, "Mira in Team");
    assert_eq!(fixture.orchestrator.pals().link_of(lane), Some((pals[0].id, crate::pals::LinkRole::Group)));
    assert_eq!(fixture.store.thread_get(lane).unwrap().unwrap().permission_mode, PermissionMode::FullAccess);
    let row = fixture.orchestrator.pals().group_row(group.id).unwrap();
    assert_eq!(row.members[0].lane_thread_id, Some(lane));
    assert_eq!(fixture.orchestrator.pal_group_lane(&row, &row.members[0]).await.unwrap(), lane, "reused");

    let instructions = fixture.orchestrator.session_instructions(&thread).unwrap().unwrap();
    assert!(instructions.text.contains("Active Koko Pal profile: Mira."));
    assert!(instructions.text.contains(
        "## Group Instructions\nFollow these owner-configured rules for this group with highest priority:\nKeep answers under three lines."
    ));
    assert!(instructions.text.contains("not listed in this conversation"));

    // Deleting the group removes the Pal's conversation for it.
    fixture.orchestrator.pal_group_delete(group.id).await.unwrap();
    assert!(fixture.orchestrator.pals().link_of(lane).is_none());
    fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_failed_turn_posts_a_notice_and_the_round_ends_without_a_marker() {
    let fixture = Fixture::new();
    let (group, pals) = group_with(&fixture, &["Mira"], koko_protocol::PalGroupReplyMode::All);
    fixture.orchestrator.pal_group_send(group_send("hello", group.id)).await.unwrap();
    // The fixture has no harness to run the turn, so it fails.
    let mut all = Vec::new();
    for _ in 0..200 {
        all = timeline(&fixture, group.id);
        if fixture.orchestrator.pals().group_get(group.id).unwrap().round.is_none() && all.len() > 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(all.len(), 2, "{all:?}");
    assert_eq!(all[1].notice, Some(koko_protocol::PalGroupNotice::MemberFailed));
    assert_eq!(all[1].author, koko_protocol::PalGroupAuthor::Pal { pal_id: pals[0].id });
    assert!(fixture.orchestrator.pals().group_get(group.id).unwrap().round.is_none());
    let refused = fixture.orchestrator.pal_group_continue(group.id).await.unwrap_err();
    assert!(refused.to_string().contains("no discussion to continue"), "no round-end marker after a round with no posts");
    fixture.orchestrator.shutdown().await;
}

// ---- Pal-to-Pal conversation, Keep talking and plans (group conversations) ----

/// A scripted harness for group tests: its sessions are [`ScriptedChild`]ren the test
/// answers turn by turn, and its one-shot helper answers with `plan_answer` (the
/// organizer's decision).
struct GroupDriver {
    kind: ProviderKind,
    spawned: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
    plan_answer: Arc<std::sync::Mutex<Option<String>>>,
}

#[async_trait::async_trait]
impl koko_drivers::AgentDriver for GroupDriver {
    fn kind(&self) -> ProviderKind {
        self.kind
    }

    async fn probe(&self, binary: Option<&PathBuf>) -> ProviderStatus {
        ScriptedDriver { kind: self.kind, spawned: self.spawned.clone() }.probe(binary).await
    }

    async fn one_shot(
        &self,
        _cwd: &std::path::Path,
        _prompt: &str,
        _binary: Option<&PathBuf>,
        _env: &std::collections::BTreeMap<String, String>,
    ) -> koko_drivers::Result<String> {
        self.plan_answer.lock().unwrap().clone().ok_or_else(|| koko_drivers::DriverError::Unsupported("helpers".into()))
    }

    async fn spawn(&self, config: koko_drivers::SessionConfig) -> koko_drivers::Result<koko_drivers::SpawnedSession> {
        ScriptedDriver { kind: self.kind, spawned: self.spawned.clone() }.spawn(config).await
    }
}

struct GroupHarness {
    fixture: Fixture,
    spawned: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
    /// What the organizer's helper answers; nothing answers while it is `None`.
    plan_answer: Arc<std::sync::Mutex<Option<String>>>,
}

impl GroupHarness {
    fn new(plan_answer: Option<String>) -> Self {
        let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
        let plan_answer = Arc::new(std::sync::Mutex::new(plan_answer));
        let mut drivers = DriverRegistry::default();
        drivers.register(Arc::new(GroupDriver { kind: ProviderKind::Codex, spawned: spawned.clone(), plan_answer: plan_answer.clone() }));
        let fixture = Fixture::with_drivers(drivers);
        std::fs::create_dir_all(&fixture.root).unwrap();
        Self { fixture, spawned, plan_answer }
    }

    /// The `nth` (from 1) group prompt sent to the conversation that speaks as `name`
    /// (`plan`: its plan step conversation), once it arrived.
    async fn turn(&self, name: &str, nth: usize, plan: bool) -> (ScriptedChild, String) {
        let header = if plan { "· plan]" } else { "\"]\nYou are" };
        eventually(|| async {
            let candidates: Vec<ScriptedChild> = self.spawned.lock().unwrap().clone();
            for child in candidates {
                let prompts: Vec<String> = child
                    .messages
                    .lock()
                    .await
                    .iter()
                    .map(|message| message.plain_text())
                    .filter(|text| {
                        text.contains("[Koko group chat") && text.contains(header) && text.contains(&format!("You are {name}"))
                    })
                    .collect();
                if prompts.len() == nth {
                    return Some((child.clone(), prompts[nth - 1].clone()));
                }
            }
            None
        })
        .await
    }

    async fn timeline_until(&self, group_id: koko_protocol::PalGroupId, count: usize) -> Vec<koko_protocol::PalGroupMessage> {
        eventually(|| async {
            let all = timeline(&self.fixture, group_id);
            (all.len() >= count).then_some(all)
        })
        .await
    }

    async fn idle(&self, group_id: koko_protocol::PalGroupId) -> koko_protocol::PalGroup {
        eventually(|| async {
            let group = self.fixture.orchestrator.pals().group_get(group_id).unwrap();
            (group.round.is_none() && group.planning.is_none()).then_some(group)
        })
        .await
    }
}

#[tokio::test]
async fn a_pal_that_mentions_another_pal_wakes_it_and_they_talk_back_and_forth() {
    let h = GroupHarness::new(None);
    let (group, pals) = group_with(&h.fixture, &["Mira", "Nova"], koko_protocol::PalGroupReplyMode::Mentioned);
    let (mira, nova) = (pals[0].id, pals[1].id);
    h.fixture.orchestrator.pal_group_send(group_send("@Mira what do you think of the launch copy?", group.id)).await.unwrap();

    let (mira_lane, prompt) = h.turn("Mira", 1, false).await;
    assert!(prompt.contains("The user mentioned you, so answer this time."));
    assert!(prompt.contains("An @name in your final reply wakes that Pal"));
    mira_lane.finish("I like it. @Nova can you check the numbers?").await;

    // Nova was not addressed by the user, but Mira's reply wakes it, with Mira's message in its delta.
    let (nova_lane, prompt) = h.turn("Nova", 1, false).await;
    assert!(prompt.contains("Mira mentioned you, so answer this time."), "{prompt}");
    assert!(prompt.contains("{\"from\":\"Mira\",\"text\":\"I like it. @Nova can you check the numbers?\"}"));
    assert!(
        prompt.contains("{\"from\":\"user\",\"text\":\"@Mira what do you think of the launch copy?\"}"),
        "Nova sees the whole conversation it missed"
    );
    assert!(prompt.contains("Start your reply with @Mira"));
    nova_lane.finish("@Mira the numbers check out.").await;

    // Nova's answer wakes Mira again; Mira sees only what is new to it.
    let (_, prompt) = h.turn("Mira", 2, false).await;
    assert!(prompt.contains("Nova mentioned you, so answer this time."));
    assert!(prompt.contains("{\"from\":\"Nova\",\"text\":\"@Mira the numbers check out.\"}"));
    assert!(!prompt.contains("launch copy"), "a delta never repeats what the Pal already saw");
    mira_lane.finish("NO_REPLY").await;

    h.idle(group.id).await;
    let all = timeline(&h.fixture, group.id);
    let kinds: Vec<_> = all.iter().map(|message| (message.author.clone(), message.kind)).collect();
    assert_eq!(
        kinds,
        vec![
            (koko_protocol::PalGroupAuthor::User, koko_protocol::PalGroupMessageKind::Message),
            (koko_protocol::PalGroupAuthor::Pal { pal_id: mira }, koko_protocol::PalGroupMessageKind::Message),
            (koko_protocol::PalGroupAuthor::Pal { pal_id: nova }, koko_protocol::PalGroupMessageKind::Message),
            (koko_protocol::PalGroupAuthor::System, koko_protocol::PalGroupMessageKind::RoundEnd),
        ]
    );
    assert_eq!(all[1].mentions, vec![nova], "a Pal's reply records whom it addressed");
    assert_eq!(all[2].mentions, vec![mira]);
    assert_eq!(all[3].mentions, vec![mira, nova], "Nova joined the round, so Continue includes it");
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn keep_talking_adds_rounds_until_a_round_stays_quiet() {
    let h = GroupHarness::new(None);
    let (group, _) = group_with(&h.fixture, &["Mira", "Nova"], koko_protocol::PalGroupReplyMode::All);
    h.fixture
        .orchestrator
        .pal_group_update(koko_protocol::PalGroupsUpdateParams {
            group_id: group.id,
            speaking_mode: Some(koko_protocol::PalGroupSpeakingMode::Sequential),
            keep_talking: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    h.fixture.orchestrator.pal_group_send(group_send("Should we ship on Friday?", group.id)).await.unwrap();
    // Round one: Mira speaks, then everyone is quiet for a circle.
    let (mira_lane, _) = h.turn("Mira", 1, false).await;
    mira_lane.finish("Friday works if QA signs off.").await;
    let (nova_lane, _) = h.turn("Nova", 1, false).await;
    nova_lane.finish("NO_REPLY").await;
    h.turn("Nova", 2, false).await.0.finish("NO_REPLY").await;
    h.turn("Mira", 2, false).await.0.finish("NO_REPLY").await;

    // A round the Pals added by themselves, with no user message.
    let (_, prompt) = h.turn("Mira", 3, false).await;
    let round = h.fixture.orchestrator.pals().group_get(group.id).unwrap().round.unwrap();
    assert_eq!(round.auto_round, 1);
    assert!(!prompt.contains("This round was started by the user"));
    mira_lane.finish("NO_REPLY").await;
    h.turn("Nova", 3, false).await.0.finish("NO_REPLY").await;

    // A quiet round posts no marker, so the chain ends there.
    let group_now = h.idle(group.id).await;
    let all = timeline(&h.fixture, group.id);
    assert_eq!(all.len(), 3, "{all:?}");
    assert_eq!(all[2].kind, koko_protocol::PalGroupMessageKind::RoundEnd);
    assert!(group_now.keep_talking);
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn an_organizer_without_a_helper_falls_back_to_a_chat_round_and_splitting_says_it_failed() {
    let h = GroupHarness::new(None);
    let (group, pals) = group_with(&h.fixture, &["Mira", "Nova"], koko_protocol::PalGroupReplyMode::All);
    h.fixture
        .orchestrator
        .pal_group_update(koko_protocol::PalGroupsUpdateParams {
            group_id: group.id,
            organizer_pal_id: Some(Some(pals[0].id)),
            speaking_mode: Some(koko_protocol::PalGroupSpeakingMode::Sequential),
            ..Default::default()
        })
        .await
        .unwrap();
    // No helper answers, so the automatic decision gives way to the usual round.
    h.fixture.orchestrator.pal_group_send(group_send("hi both", group.id)).await.unwrap();
    h.turn("Mira", 1, false).await.0.finish("NO_REPLY").await;
    h.turn("Nova", 1, false).await.0.finish("NO_REPLY").await;
    h.idle(group.id).await;

    // An explicit split that cannot be planned says so, from the organizer.
    let split = koko_protocol::PalGroupsSendParams { split_work: true, ..group_send("Write and design a launch page", group.id) };
    h.fixture.orchestrator.pal_group_send(split).await.unwrap();
    let all = h.timeline_until(group.id, 3).await;
    assert_eq!(all[2].notice, Some(koko_protocol::PalGroupNotice::PlanFailed));
    assert_eq!(all[2].author, koko_protocol::PalGroupAuthor::Pal { pal_id: pals[0].id });
    assert!(h.fixture.orchestrator.pals().group_get(group.id).unwrap().plan.is_none());
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn a_plan_is_proposed_started_given_notes_redone_continued_and_finished() {
    let h = GroupHarness::new(None);
    let (group, pals) = group_with(&h.fixture, &["Mira", "Nova"], koko_protocol::PalGroupReplyMode::All);
    let (mira, nova) = (pals[0].id, pals[1].id);
    // The organizer's answer: research then write (Mira's two steps merge into one).
    *h.plan_answer.lock().unwrap() = Some(format!(
        "```json\n{{\"needsPlan\": true, \"steps\": [{{\"botId\": \"{mira}\", \"task\": \"research\"}}, {{\"botId\": \"{mira}\", \"task\": \"outline\"}}, {{\"botId\": \"{nova}\", \"task\": \"write the post\"}}]}}\n```"
    ));
    let split = koko_protocol::PalGroupsSendParams { split_work: true, ..group_send("Make a launch post", group.id) };
    h.fixture.orchestrator.pal_group_send(split).await.unwrap();
    let all = h.timeline_until(group.id, 2).await;
    assert_eq!(all[1].kind, koko_protocol::PalGroupMessageKind::Plan);
    assert_eq!(
        all[1].author,
        koko_protocol::PalGroupAuthor::Pal { pal_id: mira },
        "with no organizer chosen, the first active Pal organizes"
    );
    assert_eq!(all[1].text, "1. Mira: research; outline\n2. Nova: write the post");
    let plan = h.idle(group.id).await.plan.unwrap();
    assert_eq!((plan.status, plan.steps.len()), (koko_protocol::PalGroupPlanStatus::Proposed, 2));
    assert_eq!(all[1].plan_id, Some(plan.id));

    // Start: step one runs in Mira's plan conversation, in the plan's folder.
    let act = |action| koko_protocol::PalGroupsPlanActParams { group_id: group.id, plan_id: plan.id, action };
    h.fixture.orchestrator.pal_group_plan_act(act(koko_protocol::PalGroupPlanAction::Start)).await.unwrap();
    let (mira_plan, brief) = h.turn("Mira", 1, true).await;
    assert!(brief.contains("step 1 is yours"));
    assert!(brief.contains("Do your step now"));
    let work_dir = h.fixture.orchestrator.pals().group_get(group.id).unwrap().plan.unwrap().work_dir.unwrap();
    assert!(brief.contains(&format!("Working directory for this plan: {work_dir}")));
    std::fs::write(std::path::Path::new(&work_dir).join("notes.md"), "facts").unwrap();
    mira_plan.finish("Research is in notes.md.").await;
    let waiting = eventually(|| async {
        let plan = h.fixture.orchestrator.pals().group_get(group.id).unwrap().plan.unwrap();
        (plan.status == koko_protocol::PalGroupPlanStatus::Waiting).then_some(plan)
    })
    .await;
    assert_eq!(waiting.steps[0].status, koko_protocol::PalGroupPlanStepStatus::Done);
    let handoff = timeline(&h.fixture, group.id).pop().unwrap();
    assert_eq!(
        (handoff.text.as_str(), handoff.files.clone(), handoff.plan_id),
        ("Research is in notes.md.", vec!["notes.md".to_owned()], Some(plan.id))
    );

    // A message while the plan waits redoes the finished step with it.
    h.fixture.orchestrator.pal_group_send(group_send("Add competitor prices too", group.id)).await.unwrap();
    let (_, brief) = h.turn("Mira", 2, true).await;
    assert!(brief.contains("You already finished this step. The user now wants changes:"));
    assert!(brief.contains("Add competitor prices too"));
    mira_plan.finish("Added prices to notes.md.").await;
    eventually(|| async {
        let plan = h.fixture.orchestrator.pals().group_get(group.id).unwrap().plan.unwrap();
        (plan.status == koko_protocol::PalGroupPlanStatus::Waiting).then_some(())
    })
    .await;

    // Continue: Nova gets step two with Mira's hand-off; a message meanwhile is a note it gets next.
    h.fixture.orchestrator.pal_group_plan_act(act(koko_protocol::PalGroupPlanAction::Continue)).await.unwrap();
    let (nova_plan, brief) = h.turn("Nova", 1, true).await;
    assert!(brief.contains("step 2 is yours"));
    assert!(brief.contains("\"note\":\"Added prices to notes.md.\""));
    h.fixture.orchestrator.pal_group_send(group_send("Keep it under 200 words", group.id)).await.unwrap();
    eventually(|| async {
        let plan = h.fixture.orchestrator.pals().group_get(group.id).unwrap().plan.unwrap();
        (plan.steps[1].pending_notes == 1).then_some(())
    })
    .await;
    nova_plan.finish("Draft is in post.md.").await;
    let (_, brief) = h.turn("Nova", 2, true).await;
    assert!(brief.contains("While you were working, the user added:"));
    assert!(brief.contains("Keep it under 200 words"));
    nova_plan.finish("Trimmed post.md to 180 words.").await;

    // A finished plan is no longer open.
    eventually(|| async { h.fixture.orchestrator.pals().group_get(group.id).unwrap().plan.is_none().then_some(()) }).await;
    let all = timeline(&h.fixture, group.id);
    assert_eq!(all.last().unwrap().kind, koko_protocol::PalGroupMessageKind::PlanEnd);
    assert_eq!(all[all.len() - 2].text, "Trimmed post.md to 180 words.");
    // Plan conversations belong to the group: deleting it removes them with it.
    h.fixture.orchestrator.pal_group_delete(group.id).await.unwrap();
    h.fixture.orchestrator.shutdown().await;
}

#[tokio::test]
async fn stopping_a_running_plan_ends_it_and_a_new_split_is_refused_while_one_runs() {
    let h = GroupHarness::new(None);
    let (group, pals) = group_with(&h.fixture, &["Mira", "Nova"], koko_protocol::PalGroupReplyMode::All);
    let (mira, nova) = (pals[0].id, pals[1].id);
    *h.plan_answer.lock().unwrap() = Some(format!(
        "{{\"needsPlan\": true, \"steps\": [{{\"botId\": \"{mira}\", \"task\": \"a\"}}, {{\"botId\": \"{nova}\", \"task\": \"b\"}}]}}"
    ));
    let split = koko_protocol::PalGroupsSendParams { split_work: true, ..group_send("Do it", group.id) };
    h.fixture.orchestrator.pal_group_send(split.clone()).await.unwrap();
    let plan = eventually(|| async { h.fixture.orchestrator.pals().group_get(group.id).unwrap().plan }).await;
    // A reply to a proposed plan revises it: the new plan replaces it.
    h.fixture.orchestrator.pal_group_send(group_send("Swap the order", group.id)).await.unwrap();
    let revised =
        eventually(|| async { h.fixture.orchestrator.pals().group_get(group.id).unwrap().plan.filter(|p| p.id != plan.id) }).await;
    assert_eq!(
        h.fixture.orchestrator.pals().plan_get(plan.id).unwrap().unwrap().state.status,
        koko_protocol::PalGroupPlanStatus::Cancelled
    );
    let act = |action| koko_protocol::PalGroupsPlanActParams { group_id: group.id, plan_id: revised.id, action };
    h.fixture.orchestrator.pal_group_plan_act(act(koko_protocol::PalGroupPlanAction::Start)).await.unwrap();
    h.turn("Mira", 1, true).await;
    let refused = h
        .fixture
        .orchestrator
        .pal_group_send(koko_protocol::PalGroupsSendParams { client_id: Some(uuid::Uuid::now_v7()), ..split })
        .await
        .unwrap_err();
    assert!(refused.to_string().contains("still has a plan in progress"));
    let dismissed = h.fixture.orchestrator.pal_group_plan_act(act(koko_protocol::PalGroupPlanAction::Dismiss)).await.unwrap_err();
    assert!(dismissed.to_string().contains("Stop it first"));
    let group_now = h.fixture.orchestrator.pal_group_plan_act(act(koko_protocol::PalGroupPlanAction::Stop)).await.unwrap();
    assert!(group_now.plan.is_none());
    let all = timeline(&h.fixture, group.id);
    assert_eq!(all.last().unwrap().notice, Some(koko_protocol::PalGroupNotice::PlanStopped));
    h.fixture.orchestrator.shutdown().await;
}
