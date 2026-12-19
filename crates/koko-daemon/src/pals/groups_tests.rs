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
    let message = NewMessage {
        author: PalGroupAuthor::User,
        text: text.into(),
        mentions: Vec::new(),
        mention_all: false,
        kind: PalGroupMessageKind::Message,
        notice: None,
        client_id: None,
    };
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
        author: PalGroupAuthor::User,
        text: "once".into(),
        mentions: vec![mira],
        mention_all: false,
        kind: PalGroupMessageKind::Message,
        notice: None,
        client_id: Some(client),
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
    let round = ActiveRound::new(vec![pal]);
    let id = round.id;
    let token = round.token.clone();
    runtime.start_round(group, round);
    runtime.update_round(group, id, |round| {
        round.speaking.insert(pal, lane);
        round.posted = 2;
    });
    runtime.update_round(group, uuid::Uuid::now_v7(), |round| round.posted = 9);
    let wire = runtime.round(group).unwrap().wire();
    assert_eq!((wire.speaking, wire.posted), (vec![pal], 2));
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
