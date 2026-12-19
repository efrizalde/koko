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
    koko_protocol::PalGroupsSendParams { group_id, text: text.into(), mentions: Vec::new(), mention_all: false, client_id: None }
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
        })
        .await
        .unwrap();
    let row = fixture.orchestrator.pals().group_row(group.id).unwrap();
    let lane = fixture.orchestrator.pal_group_lane(&row, &row.members[0]).await.unwrap();
    let thread = fixture.store.thread_get(lane).unwrap().unwrap();
    assert_eq!(thread.project_id, FREE_CHAT_PROJECT_ID);
    assert_eq!(thread.title, "Mira in Team");
    assert_eq!(fixture.orchestrator.pals().link_of(lane), Some((pals[0].id, crate::pals::LinkRole::Group)));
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
