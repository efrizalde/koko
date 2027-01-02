// Included into the parent fixture module: Pal chat apps (`pal_channels.rs`, #248). The fixture has no harness, so every turn
// fails; that is enough to see a message delivered once, routed to its lane and answered in the right words.

mod pal_channel_fixture {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use async_trait::async_trait;
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;

    use crate::pals::channels::{Attachment, BotIdentity, ChannelResult, ReplyTarget, Transport, TransportEvent};

    #[derive(Default)]
    pub(super) struct Recorder {
        pub sent: Mutex<Vec<(ReplyTarget, String)>>,
    }

    #[async_trait]
    impl Transport for Recorder {
        async fn identify(&self) -> ChannelResult<BotIdentity> {
            Ok(BotIdentity::default())
        }

        async fn run(&self, _bot: &BotIdentity, _events: &mpsc::Sender<TransportEvent>, cancel: &CancellationToken) -> ChannelResult<()> {
            cancel.cancelled().await;
            Ok(())
        }

        async fn send(&self, target: &ReplyTarget, text: &str) -> ChannelResult<()> {
            self.sent.lock().unwrap().push((target.clone(), text.to_owned()));
            Ok(())
        }

        async fn typing(&self, _target: &ReplyTarget) -> ChannelResult<()> {
            Ok(())
        }

        async fn download(&self, _attachment: &Attachment, _max_bytes: usize) -> ChannelResult<Vec<u8>> {
            Ok(vec![0x89, b'P', b'N', b'G'])
        }

        fn text_limit(&self) -> usize {
            2000
        }

        fn typing_every(&self) -> Option<Duration> {
            None
        }
    }

    pub(super) fn sent(recorder: &Arc<Recorder>) -> Vec<String> {
        recorder.sent.lock().unwrap().iter().map(|(_, text)| text.clone()).collect()
    }
}

fn channel_message(kind: crate::pals::channels::ChatKind, key: &str, sender: &str, chat: &str) -> crate::pals::channels::InboundMessage {
    crate::pals::channels::InboundMessage {
        provider: koko_protocol::PalChannelProvider::Telegram,
        message_key: key.into(),
        kind,
        chat_id: chat.into(),
        thread_id: None,
        chat_name: Some("Family".into()),
        sender_id: sender.into(),
        sender_name: if sender == "111" { "Ef".into() } else { "Sam".into() },
        text: "what should we cook tonight?".into(),
        addressed: false,
        quoted: None,
        attachments: Vec::new(),
        reply: crate::pals::channels::ReplyTarget { chat_id: chat.into(), thread: None, reply_to: None },
    }
}

fn telegram_channel(fixture: &Fixture, pal: &koko_protocol::Pal) -> koko_protocol::PalChannel {
    let pals = fixture.orchestrator.pals();
    let created = pals
        .channel_create(koko_protocol::PalChannelsCreateParams {
            pal_id: pal.id,
            provider: koko_protocol::PalChannelProvider::Telegram,
            label: None,
            owner_user_ids: vec!["111".into()],
        })
        .unwrap();
    pals.channel_set_secrets(created.id, Some(&format!("123456:{}", "ab".repeat(15))), None).unwrap();
    pals.channel_update(koko_protocol::PalChannelsUpdateParams {
        channel_id: created.id,
        label: None,
        enabled: Some(true),
        owner_user_ids: None,
        audience: Some(koko_protocol::PalChannelAudience::Listed),
        allowed_user_ids: Some(vec!["222".into()]),
        allowed_chat_ids: Some(vec!["-1".into()]),
        group_replies: None,
        guest_access: None,
        guest_memory: None,
        guest_reply_limit: Some(1),
    })
    .unwrap()
}

#[tokio::test]
async fn a_chat_message_opens_its_lane_once_and_answers_the_owner_and_guests_in_their_own_words() {
    use crate::pals::channels::ChatKind;
    let fixture = Fixture::new();
    let pal = codex_pal(&fixture, "Mira");
    let channel = telegram_channel(&fixture, &pal);
    let recorder = std::sync::Arc::new(pal_channel_fixture::Recorder::default());
    let transport: std::sync::Arc<dyn crate::pals::channels::Transport> = recorder.clone();
    let cancel = tokio_util::sync::CancellationToken::new();
    let deliver = |message| fixture.orchestrator.pal_channel_message(channel.id, transport.clone(), message, &cancel);

    // The owner's direct message: a private lane, and the failure in plain words.
    deliver(channel_message(ChatKind::Direct, "111:1", "111", "111")).await;
    let owner_sent = pal_channel_fixture::sent(&recorder);
    assert_eq!(owner_sent.len(), 1, "{owner_sent:?}");
    assert!(owner_sent[0].starts_with("I could not answer: "), "{owner_sent:?}");
    let owner_lane = fixture
        .orchestrator
        .pals()
        .threads(pal.id)
        .unwrap()
        .into_iter()
        .find(|(_, role)| *role == crate::pals::LinkRole::Channel)
        .map(|(thread_id, _)| thread_id)
        .unwrap();
    let lane = fixture.orchestrator.pals().channel_lane_of_thread(owner_lane).unwrap();
    assert!(!lane.shared);
    assert_eq!(lane.kind, "owner_dm");
    assert!(!fixture.orchestrator.pals().others_speak_in(owner_lane));
    assert!(!lane.lane_key_hash.contains("111"));
    let thread = fixture.store.thread_get(owner_lane).unwrap().unwrap();
    assert_eq!(thread.title, "Mira on Telegram: Ef");
    assert_eq!(thread.permission_mode, PermissionMode::FullAccess);
    assert_eq!(thread.project_id, FREE_CHAT_PROJECT_ID);

    // A redelivery of the same message is not answered twice.
    deliver(channel_message(ChatKind::Direct, "111:1", "111", "111")).await;
    assert_eq!(pal_channel_fixture::sent(&recorder).len(), 1);

    // A stranger is ignored and gets no lane.
    deliver(channel_message(ChatKind::Direct, "333:1", "333", "333")).await;
    assert_eq!(pal_channel_fixture::sent(&recorder).len(), 1);

    // A listed guest: a shared lane that asks the owner before tools, and no failure detail.
    deliver(channel_message(ChatKind::Direct, "222:1", "222", "222")).await;
    let sent = pal_channel_fixture::sent(&recorder);
    assert_eq!(sent.last().map(String::as_str), Some("I could not answer just now."), "{sent:?}");
    let guest_lane = fixture
        .orchestrator
        .pals()
        .threads(pal.id)
        .unwrap()
        .into_iter()
        .filter(|(thread_id, role)| *role == crate::pals::LinkRole::Channel && *thread_id != owner_lane)
        .map(|(thread_id, _)| thread_id)
        .next()
        .unwrap();
    let lane = fixture.orchestrator.pals().channel_lane_of_thread(guest_lane).unwrap();
    assert!(lane.shared);
    assert_eq!(lane.kind, "guest_dm");
    assert_eq!(fixture.store.thread_get(guest_lane).unwrap().unwrap().permission_mode, PermissionMode::Supervised);
    // Nobody signs in to a site where a guest could then use it.
    assert!(fixture.orchestrator.pals().others_speak_in(guest_lane));
    let mut helper = fixture.thread(koko_protocol::ThreadStatus::Idle);
    assert!(fixture.orchestrator.ensure_sign_in_allowed(helper.id).is_ok());
    helper.parent_thread_id = Some(guest_lane);
    fixture.store.thread_upsert(&helper).unwrap();
    assert!(fixture.orchestrator.ensure_sign_in_allowed(helper.id).is_err(), "nor in an agent it starts");
    let instructions =
        fixture.orchestrator.session_instructions(&fixture.store.thread_get(guest_lane).unwrap().unwrap()).unwrap().unwrap();
    assert!(instructions.text.contains("## Talking on Telegram"));
    assert!(instructions.text.contains("Only messages marked as from your owner"));

    // The guest limit (1 here): the next guest message gets the pause notice once, then silence until the owner speaks.
    deliver(channel_message(ChatKind::Direct, "222:2", "222", "222")).await;
    assert_eq!(pal_channel_fixture::sent(&recorder).last().map(String::as_str), Some("I will wait for my owner before I reply here again."));
    let before = pal_channel_fixture::sent(&recorder).len();
    deliver(channel_message(ChatKind::Direct, "222:3", "222", "222")).await;
    assert_eq!(pal_channel_fixture::sent(&recorder).len(), before);

    // In a group, nobody mentioned the Pal: no answer, but the message is kept as context.
    deliver(channel_message(ChatKind::Group, "-1:1", "222", "-1")).await;
    assert_eq!(pal_channel_fixture::sent(&recorder).len(), before);
    let mut addressed = channel_message(ChatKind::Group, "-1:2", "111", "-1");
    addressed.addressed = true;
    deliver(addressed).await;
    assert_eq!(pal_channel_fixture::sent(&recorder).len(), before + 1);
    let group_lanes = fixture
        .orchestrator
        .pals()
        .threads(pal.id)
        .unwrap()
        .into_iter()
        .filter_map(|(thread_id, _)| fixture.orchestrator.pals().channel_lane_of_thread(thread_id))
        .filter(|lane| lane.kind == "group")
        .count();
    assert_eq!(group_lanes, 1);

    // A lane that exists follows the guest setting both ways, and the owner's chat never does.
    let mode = |thread_id| fixture.store.thread_get(thread_id).unwrap().unwrap().permission_mode;
    for (access, expected) in [
        (koko_protocol::PalChannelGuestAccess::SameAsOwner, PermissionMode::FullAccess),
        (koko_protocol::PalChannelGuestAccess::Auto, PermissionMode::Auto),
        (koko_protocol::PalChannelGuestAccess::AskOwner, PermissionMode::Supervised),
    ] {
        let change = serde_json::from_value(json!({ "channel_id": channel.id, "guest_access": access })).unwrap();
        fixture.orchestrator.pals().channel_update(change).unwrap();
        for lane in [guest_lane, owner_lane] {
            until(async || !matches!(fixture.store.thread_get(lane).unwrap().unwrap().status, ThreadStatus::Running)).await;
            fixture.orchestrator.send(lane, UserMessage::text("hello")).await.unwrap();
        }
        assert_eq!((mode(guest_lane), mode(owner_lane)), (expected, PermissionMode::FullAccess));
    }
    let widen = set_mode(&fixture.store.thread_get(guest_lane).unwrap().unwrap(), PermissionMode::FullAccess);
    assert!(fixture.orchestrator.update_session_fields(widen).await.unwrap_err().to_string().contains("Guests setting"));
    fixture.orchestrator.shutdown().await;
}
