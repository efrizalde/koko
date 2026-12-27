use koko_protocol::{
    PalGroupAuthor, PalGroupMember, PalGroupMemberStatus, PalGroupMessageKind, PalGroupNotice, PalGroupReplyMode, PalGroupsCreateParams,
    PalGroupsMessagesParams, PalGroupsUpdateParams, PalsCreateParams,
};
use koko_store::Store;

use super::*;
use crate::pals::store::PalDb;

struct Setup {
    _dir: crate::network::testutil::TempDir,
    service: PalService,
}

fn setup() -> Setup {
    let dir = crate::network::testutil::TempDir::new("pal-groups");
    let store = Store::open_in_memory().unwrap();
    let service = PalService::for_tests(store, dir.path());
    Setup { _dir: dir, service }
}

fn pal(service: &PalService, name: &str) -> PalId {
    service.create(PalsCreateParams { name: name.into(), ..Default::default() }).unwrap().id
}

fn say(service: &PalService, group_id: PalGroupId, text: &str) -> PalGroupMessage {
    let message = NewMessage::new(PalGroupAuthor::User, PalGroupMessageKind::Message, text.into());
    service.group_append(group_id, &message).unwrap().0
}

#[test]
fn creating_checks_the_name_and_members() {
    let s = setup();
    let mira = pal(&s.service, "Mira");
    let create = |name: &str, pal_ids: Vec<PalId>| {
        s.service.group_create(PalGroupsCreateParams { name: name.into(), pal_ids, ..Default::default() })
    };
    assert!(matches!(create("  ", vec![mira]), Err(PalError::Invalid(_))));
    assert!(matches!(create(&"x".repeat(41), vec![mira]), Err(PalError::Invalid(_))));
    assert!(matches!(create("Team", vec![]), Err(PalError::Invalid(_))));
    assert!(matches!(create("Team", vec![mira, mira]), Err(PalError::Invalid(_))));
    let seven: Vec<PalId> = (0..7).map(|n| pal(&s.service, &format!("P{n}"))).collect();
    assert!(matches!(create("Team", seven), Err(PalError::Invalid(_))));
    assert!(matches!(create("Team", vec![uuid::Uuid::now_v7()]), Err(PalError::NotFound(_))));

    let group = create(" Team ", vec![mira]).unwrap();
    assert_eq!(group.name, "Team");
    assert_eq!(group.reply_mode, PalGroupReplyMode::All);
    assert_eq!(group.members, vec![PalGroupMember { pal_id: mira, status: PalGroupMemberStatus::Active, settings: Default::default() }]);
    assert!(group.round.is_none());
    assert_eq!(s.service.groups_list().unwrap().len(), 1);
}

#[test]
fn the_timeline_numbers_messages_pages_both_ways_and_posts_a_client_id_once() {
    let s = setup();
    let mira = pal(&s.service, "Mira");
    let group = s.service.group_create(PalGroupsCreateParams { name: "Team".into(), pal_ids: vec![mira], ..Default::default() }).unwrap();
    for n in 1..=5 {
        assert_eq!(say(&s.service, group.id, &format!("m{n}")).seq, n);
    }
    let page = |before: Option<u64>, after: Option<u64>, limit: u32| {
        s.service
            .group_messages(&PalGroupsMessagesParams { group_id: group.id, before_seq: before, after_seq: after, limit: Some(limit) })
            .unwrap()
    };
    let newest = page(None, None, 2);
    assert_eq!(newest.messages.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![4, 5]);
    assert!(newest.has_more);
    let older = page(Some(4), None, 10);
    assert_eq!(older.messages.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![1, 2, 3]);
    assert!(!older.has_more);
    let after = page(None, Some(3), 10);
    assert_eq!(after.messages.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![4, 5]);

    let client = uuid::Uuid::now_v7();
    let message = NewMessage {
        mentions: vec![mira],
        client_id: Some(client),
        ..NewMessage::new(PalGroupAuthor::User, PalGroupMessageKind::Message, "once".into())
    };
    let (first, created) = s.service.group_append(group.id, &message).unwrap();
    assert!(created);
    let (again, created) = s.service.group_append(group.id, &message).unwrap();
    assert!(!created);
    assert_eq!(first, again);
    assert_eq!(first.mentions, vec![mira]);
    assert_eq!(s.service.group_get(group.id).unwrap().last_message.unwrap().seq, 6);

    // A Pal's unseen messages skip round-end markers; the seen mark only moves forward.
    let end = NewMessage { author: PalGroupAuthor::System, kind: PalGroupMessageKind::RoundEnd, ..message.clone() };
    let end = NewMessage { client_id: None, ..end };
    s.service.group_append(group.id, &end).unwrap();
    s.service.group_append(group.id, &NewMessage::notice(mira, PalGroupNotice::MemberFailed, "boom".into())).unwrap();
    let unseen = s.service.group_messages_since(group.id, 5).unwrap();
    assert_eq!(unseen.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![6, 8]);
    assert_eq!(unseen[1].notice, Some(PalGroupNotice::MemberFailed));
    s.service.group_member_seen(group.id, mira, 6).unwrap();
    s.service.group_member_seen(group.id, mira, 2).unwrap();
    assert_eq!(s.service.group_row(group.id).unwrap().members[0].last_seen_seq, 6);
}

#[test]
fn updating_members_keeps_what_kept_members_saw_and_returns_removed_conversations() {
    let s = setup();
    let mira = pal(&s.service, "Mira");
    let nova = pal(&s.service, "Nova");
    let ada = pal(&s.service, "Ada");
    let group =
        s.service.group_create(PalGroupsCreateParams { name: "Team".into(), pal_ids: vec![mira, nova], ..Default::default() }).unwrap();
    let mira_lane = uuid::Uuid::now_v7();
    let nova_lane = uuid::Uuid::now_v7();
    s.service.group_set_lane(group.id, mira, Some(mira_lane)).unwrap();
    s.service.group_set_lane(group.id, nova, Some(nova_lane)).unwrap();
    s.service.group_member_seen(group.id, mira, 3).unwrap();
    assert_eq!(s.service.group_of_lane(nova_lane).unwrap().id, group.id);

    let member = |pal_id, status| PalGroupMember { pal_id, status, settings: Default::default() };
    let (updated, removed, changed) = s
        .service
        .group_update(PalGroupsUpdateParams {
            group_id: group.id,
            name: Some("Crew".into()),
            reply_mode: Some(PalGroupReplyMode::Mentioned),
            speaking_mode: None,
            group_prompt: Some("Answer in English.".into()),
            members: Some(vec![member(ada, PalGroupMemberStatus::Active), member(mira, PalGroupMemberStatus::Inactive)]),
            ..Default::default()
        })
        .unwrap();
    assert!(changed);
    assert_eq!(removed, vec![nova_lane]);
    assert_eq!(updated.name, "Crew");
    assert_eq!(updated.reply_mode, PalGroupReplyMode::Mentioned);
    assert_eq!(updated.group_prompt, "Answer in English.");
    assert_eq!(updated.members.iter().map(|m| m.pal_id).collect::<Vec<_>>(), vec![ada, mira], "the new order is kept");
    let row = s.service.group_row(group.id).unwrap();
    assert_eq!(row.members[1].last_seen_seq, 3);
    assert_eq!(row.members[1].lane_thread_id, Some(mira_lane));
    assert!(s.service.group_of_lane(nova_lane).is_none());

    // The same members again change nothing.
    let same = PalGroupsUpdateParams {
        group_id: group.id,
        name: None,
        reply_mode: None,
        speaking_mode: None,
        group_prompt: None,
        members: Some(updated.members.clone()),
        ..Default::default()
    };
    assert!(!s.service.group_update(same).unwrap().2);

    let lanes = s.service.group_delete(group.id).unwrap();
    assert_eq!(lanes, vec![mira_lane]);
    assert!(matches!(s.service.group_get(group.id), Err(PalError::NotFound(_))));
}

#[test]
fn deleting_a_pal_removes_it_from_its_groups() {
    let s = setup();
    let mira = pal(&s.service, "Mira");
    let nova = pal(&s.service, "Nova");
    let group =
        s.service.group_create(PalGroupsCreateParams { name: "Team".into(), pal_ids: vec![mira, nova], ..Default::default() }).unwrap();
    s.service.forget(nova).unwrap();
    assert_eq!(s.service.group_get(group.id).unwrap().members.iter().map(|m| m.pal_id).collect::<Vec<_>>(), vec![mira]);
}

#[test]
fn the_round_runtime_tracks_and_cancels_one_round_per_group() {
    let runtime = GroupRuntime::default();
    let group = uuid::Uuid::now_v7();
    let pal = uuid::Uuid::now_v7();
    let lane = uuid::Uuid::now_v7();
    let round = ActiveRound::new(vec![pal], 0);
    let id = round.id;
    let token = round.token.clone();
    runtime.start_round(group, round);
    runtime.update_round(group, id, |round| {
        round.speaking.insert(pal, lane);
        round.posted = 2;
    });
    runtime.update_round(group, uuid::Uuid::now_v7(), |round| round.posted = 9);
    let wire = runtime.round(group).unwrap().wire();
    assert_eq!((wire.speaking, wire.speaking_threads, wire.posted), (vec![pal], vec![lane], 2));
    assert_eq!(runtime.cancel_round(group), Some(vec![lane]));
    assert!(token.is_cancelled());
    assert!(runtime.round(group).is_none());
    assert!(runtime.take_interrupted(lane));
    assert!(!runtime.take_interrupted(lane), "the mark is read once");
    assert_eq!(runtime.cancel_round(group), None);
}

#[test]
fn an_older_database_gains_the_group_tables() {
    let dir = crate::network::testutil::TempDir::new("pal-groups-upgrade");
    let path = dir.path().join("pals.sqlite");
    {
        let db = PalDb::open(&path).unwrap();
        db.conn.execute_batch("DROP TABLE pal_group_messages; DROP TABLE pal_group_members; DROP TABLE pal_groups;").unwrap();
    }
    let db = PalDb::open(&path).unwrap();
    assert!(db.groups().unwrap().is_empty());
}

#[test]
fn a_database_from_before_conversations_gains_their_columns() {
    let dir = crate::network::testutil::TempDir::new("pal-groups-columns");
    let path = dir.path().join("pals.sqlite");
    {
        let db = PalDb::open(&path).unwrap();
        // The group tables as they first shipped.
        db.conn
            .execute_batch(
                "DROP TABLE pal_group_plan_lanes; DROP TABLE pal_group_plans; DROP TABLE pal_group_messages; DROP TABLE pal_group_members; DROP TABLE pal_groups;
                 CREATE TABLE pal_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, reply_mode TEXT NOT NULL, speaking_mode TEXT NOT NULL,
                   group_prompt TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE pal_group_messages (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, seq INTEGER NOT NULL, author_kind TEXT NOT NULL,
                   author_pal_id TEXT, text TEXT NOT NULL DEFAULT '', mentions TEXT NOT NULL DEFAULT '[]', mention_all INTEGER NOT NULL DEFAULT 0,
                   kind TEXT NOT NULL, notice TEXT, client_id TEXT, created_at TEXT NOT NULL, UNIQUE (group_id, seq));
                 INSERT INTO pal_groups VALUES ('018f0000-0000-7000-8000-000000000001', 'Old', 'all', 'auto', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                 INSERT INTO pal_group_messages (id, group_id, seq, author_kind, text, kind, created_at)
                   VALUES ('018f0000-0000-7000-8000-000000000002', '018f0000-0000-7000-8000-000000000001', 1, 'user', 'hi', 'message', '2026-01-01T00:00:00Z');",
            )
            .unwrap();
    }
    let db = PalDb::open(&path).unwrap();
    let group = &db.groups().unwrap()[0];
    assert_eq!((group.name.as_str(), group.organizer_pal_id, group.keep_talking, group.auto_continue_plan), ("Old", None, false, false));
    let (messages, _) = db.messages(group.id, None, None, 10).unwrap();
    assert_eq!((messages[0].text.as_str(), messages[0].attachments.len(), messages[0].plan_id), ("hi", 0, None));
}

#[test]
fn the_organizer_keep_talking_and_auto_continue_are_saved_and_the_organizer_must_be_a_member() {
    let s = setup();
    let (mira, nova, ada) = (pal(&s.service, "Mira"), pal(&s.service, "Nova"), pal(&s.service, "Ada"));
    let group =
        s.service.group_create(PalGroupsCreateParams { name: "Team".into(), pal_ids: vec![mira, nova], ..Default::default() }).unwrap();
    assert!((group.organizer_pal_id, group.keep_talking, group.auto_continue_plan) == (None, false, false));
    let (updated, _, _) = s
        .service
        .group_update(PalGroupsUpdateParams {
            group_id: group.id,
            organizer_pal_id: Some(Some(nova)),
            keep_talking: Some(true),
            auto_continue_plan: Some(true),
            ..Default::default()
        })
        .unwrap();
    assert_eq!((updated.organizer_pal_id, updated.keep_talking, updated.auto_continue_plan), (Some(nova), true, true));
    let refused =
        s.service.group_update(PalGroupsUpdateParams { group_id: group.id, organizer_pal_id: Some(Some(ada)), ..Default::default() });
    assert!(matches!(refused, Err(PalError::Invalid(_))));
    // Removing the organizer clears it; `null` clears it too.
    let (updated, _, _) = s
        .service
        .group_update(PalGroupsUpdateParams {
            group_id: group.id,
            members: Some(vec![PalGroupMember { pal_id: mira, status: PalGroupMemberStatus::Active, settings: Default::default() }]),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(updated.organizer_pal_id, None);
    let (updated, _, _) = s
        .service
        .group_update(PalGroupsUpdateParams { group_id: group.id, organizer_pal_id: Some(Some(mira)), ..Default::default() })
        .unwrap();
    assert_eq!(updated.organizer_pal_id, Some(mira));
    let (updated, _, _) =
        s.service.group_update(PalGroupsUpdateParams { group_id: group.id, organizer_pal_id: Some(None), ..Default::default() }).unwrap();
    assert_eq!(updated.organizer_pal_id, None);
    // Present-or-null on the wire.
    let params: PalGroupsUpdateParams =
        serde_json::from_value(serde_json::json!({"group_id": group.id, "organizer_pal_id": null})).unwrap();
    assert_eq!(params.organizer_pal_id, Some(None));
    let params: PalGroupsUpdateParams = serde_json::from_value(serde_json::json!({"group_id": group.id})).unwrap();
    assert_eq!(params.organizer_pal_id, None);
}

#[test]
fn an_open_plan_shows_on_the_group_and_its_lanes_are_found_and_deleted_with_it() {
    use crate::pals::plans::{PlanState, StepDraft};
    use koko_protocol::{PalGroupAttachment, PalGroupPlanStatus};
    let s = setup();
    let (mira, nova) = (pal(&s.service, "Mira"), pal(&s.service, "Nova"));
    let group =
        s.service.group_create(PalGroupsCreateParams { name: "Team".into(), pal_ids: vec![mira, nova], ..Default::default() }).unwrap();
    let request = say(&s.service, group.id, "make a post");
    let now = chrono::Utc::now();
    let mut plan = PlanRow {
        id: uuid::Uuid::now_v7(),
        group_id: group.id,
        organizer_pal_id: mira,
        request_seq: request.seq,
        request_text: request.text.clone(),
        request_attachments: vec![PalGroupAttachment {
            asset_id: uuid::Uuid::now_v7(),
            name: "brief.pdf".into(),
            media_type: "application/pdf".into(),
            size: 3,
        }],
        state: PlanState::proposed(vec![
            StepDraft { pal_id: mira, task: "research".into() },
            StepDraft { pal_id: nova, task: "write".into() },
        ]),
        work_dir: None,
        created_at: now,
        updated_at: now,
    };
    s.service.plan_save(&mut plan).unwrap();
    let wire = s.service.group_get(group.id).unwrap().plan.unwrap();
    assert_eq!((wire.id, wire.status, wire.steps.len(), wire.steps[1].task.as_str()), (plan.id, PalGroupPlanStatus::Proposed, 2, "write"));
    plan.state.start().unwrap();
    plan.state.steps[0].notes.push(crate::pals::plans::PlanNote { text: "also a title".into(), attachments: vec![] });
    s.service.plan_save(&mut plan).unwrap();
    let read = s.service.plan_get(plan.id).unwrap().unwrap();
    assert_eq!(read.state, plan.state);
    assert_eq!(read.request_attachments, plan.request_attachments);
    assert_eq!(s.service.group_get(group.id).unwrap().plan.unwrap().steps[0].pending_notes, 1);
    assert!(s.service.plan_dir(group.id, plan.id).ends_with(format!("groups/{}/plans/{}", group.id, plan.id)));

    let lane = uuid::Uuid::now_v7();
    s.service.plan_lane_set(plan.id, group.id, nova, lane).unwrap();
    assert_eq!(s.service.plan_lane(plan.id, nova).unwrap(), Some(lane));
    assert_eq!(s.service.group_of_lane(lane).map(|group| group.id), Some(group.id), "a plan conversation belongs to its group");
    plan.state.stop().unwrap();
    s.service.plan_save(&mut plan).unwrap();
    assert!(s.service.group_get(group.id).unwrap().plan.is_none(), "a cancelled plan is not open");
    assert_eq!(s.service.group_delete(group.id).unwrap(), vec![lane]);
}

#[test]
fn the_runtime_tracks_planning_and_a_running_step() {
    let runtime = GroupRuntime::default();
    let group = uuid::Uuid::now_v7();
    let (mira, nova) = (uuid::Uuid::now_v7(), uuid::Uuid::now_v7());
    let first = runtime.start_planning(group, mira);
    let second = runtime.start_planning(group, nova);
    assert!(first.token.is_cancelled(), "a new planning replaces the old");
    assert_eq!(runtime.planning(group), Some(nova));
    runtime.finish_planning(group, first.id);
    assert_eq!(runtime.planning(group), Some(nova), "the old planning cannot clear the new");
    assert!(runtime.cancel_planning(group));
    assert!(second.token.is_cancelled() && runtime.planning(group).is_none());
    assert!(!runtime.cancel_planning(group));

    let step = runtime.start_step(group);
    let lane = uuid::Uuid::now_v7();
    runtime.set_step_lane(group, step.id, lane);
    let stopped = runtime.cancel_step(group).unwrap();
    assert_eq!(stopped.lane, Some(lane));
    assert!(step.token.is_cancelled());
    assert!(runtime.take_interrupted(lane));
    assert!(runtime.cancel_step(group).is_none());
}
