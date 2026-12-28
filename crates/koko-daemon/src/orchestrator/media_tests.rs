// Media outside the event log (#298). Included into `orchestrator::tests` for its fixture.

fn pasted_png(size: usize) -> String {
    use base64::Engine;
    // A real, decodable PNG (noise, so it stays large): images are
    // validated by their bytes before they reach the agent (#535).
    let side = ((size / 3) as f64).sqrt().ceil() as u32 + 16;
    let image = image::RgbImage::from_fn(side, side, |x, y| {
        let n = x.wrapping_mul(2_654_435_761) ^ y.wrapping_mul(40_503);
        image::Rgb([(n >> 16) as u8, (n >> 8) as u8, n as u8])
    });
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(image).write_to(&mut bytes, image::ImageFormat::Png).unwrap();
    assert!(bytes.get_ref().len() >= size, "pasted PNG is {} bytes, wanted at least {size}", bytes.get_ref().len());
    base64::engine::general_purpose::STANDARD.encode(bytes.into_inner())
}

#[tokio::test]
async fn a_large_pasted_image_reaches_the_agent_inline_is_stored_as_a_reference_and_a_retry_is_the_same_send() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&thread).unwrap();
    let (_live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
    let message = UserMessage {
        parts: vec![
            ContentPart::Text { text: "what is wrong here?".into() },
            ContentPart::Image { media_type: "image/png".into(), data: pasted_png(60_000) },
        ],
    };
    let params = || methods::ThreadsSendParams { thread_id: thread.id, message: message.clone(), message_id: None, interaction_mode: None, pal_mentions: Vec::new(), reply_to_consultation_id: None };
    let message_id = Uuid::now_v7();
    let send = |id: Uuid| {
        let mut params = params();
        params.message_id = Some(id);
        fixture.orchestrator.send_client_message(params)
    };
    let first = send(message_id).await.unwrap();
    eventually(|| async { (!messages.lock().await.is_empty()).then_some(()) }).await;
    // The agent got the picture itself, after the model and effort line.
    assert!(messages.lock().await[0].parts.contains(&message.parts[1]));
    // The event holds a reference, and the file is in the data folder's assets.
    let stored = fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .find_map(|event| match event.payload {
            EventPayload::TurnStarted { message, .. } => Some(message),
            _ => None,
        })
        .unwrap();
    let ContentPart::Media { media } = &stored.parts[1] else { panic!("expected a stored reference, got {:?}", stored.parts[1]) };
    assert!(fixture.store.media_dir().unwrap().file(&media.hash).unwrap().exists());
    // A client that lost the reply sends the same message again: it is the same send, not a conflict.
    let again = send(message_id).await.unwrap();
    assert_eq!(again.turn_id, first.turn_id);
    assert_eq!(messages.lock().await.len(), 1);
}

#[tokio::test]
async fn an_unchanged_command_list_is_stored_once_per_session() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&thread).unwrap();
    let commands = vec![ProviderCommand { name: "review".into(), description: "Review the diff".into(), ..Default::default() }];
    let count = || {
        fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .filter(|event| matches!(event.payload, EventPayload::ProviderCommandsUpdated { .. }))
            .count()
    };
    let (live, _, _) = fixture.park_recording(&thread, Instant::now()).await;
    for _ in 0..3 {
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::CommandsUpdated(commands.clone())).await.unwrap();
    }
    assert_eq!(count(), 1);
    let instance = ProviderInstance::default_for(ProviderKind::ClaudeCode);
    let transition = EventPayload::SessionTransitioned { from: instance.clone(), to: instance, native_resume: false, text: "switched".into(), handoff_summary: None, handoff_source: None, carried_facts: None };
    fixture.orchestrator.emit(thread.id, None, transition).unwrap();
    fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::CommandsUpdated(commands.clone())).await.unwrap();
    assert_eq!(count(), 2, "the first list after a session transition is written");
}

#[test]
fn a_moved_or_forked_thread_carries_no_media_reference() {
    // Moves and forks carry text (design §7.2): an image is "[image]", never a hash the other machine lacks.
    let media = MediaRef { hash: "a".repeat(64), mime: "image/png".into(), size: 1, encoding: Default::default() };
    let message = UserMessage { parts: vec![ContentPart::Text { text: "see ".into() }, ContentPart::Media { media }] };
    assert_eq!(message.plain_text(), "see [image]");
}

#[tokio::test]
async fn an_attached_document_reaches_the_agent_as_a_readable_file_and_stays_a_chip_in_the_thread() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&thread).unwrap();
    let (_live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
    // What the desktop's upload leaves on the machine that runs the chat (`POST /assets`).
    let id = Uuid::now_v7();
    let assets = &fixture.orchestrator.inner.paths.assets;
    std::fs::create_dir_all(assets).unwrap();
    std::fs::write(assets.join(id.to_string()), "# Handoff\n").unwrap();
    let info = methods::AssetInfo { id, name: "HANDOFF.md".into(), media_type: "text/markdown".into(), size: 10, created_at: chrono::Utc::now() };
    fixture.store.asset_insert(&info).unwrap();
    let attachment = ContentPart::Attachment { asset_id: id, name: info.name.clone(), media_type: info.media_type.clone(), size: info.size, duration_ms: None };
    let message = UserMessage { parts: vec![ContentPart::Text { text: "continue from this".into() }, attachment.clone()] };
    fixture
        .orchestrator
        .send_client_message(methods::ThreadsSendParams { thread_id: thread.id, message, message_id: None, interaction_mode: None, pal_mentions: Vec::new(), reply_to_consultation_id: None })
        .await
        .unwrap();
    eventually(|| async { (!messages.lock().await.is_empty()).then_some(()) }).await;
    // The agent gets a path it can open, named with the file's own extension.
    let ContentPart::Text { text } = &messages.lock().await[0].parts[1] else { panic!("expected the file's path") };
    let path = assets.join(format!("{id}.md"));
    assert!(text.contains("HANDOFF.md") && text.contains(&path.display().to_string()), "{text}");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "# Handoff\n");
    // The thread keeps the chip.
    let stored = fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .find_map(|event| match event.payload {
            EventPayload::TurnStarted { message, .. } => Some(message),
            _ => None,
        })
        .unwrap();
    assert_eq!(stored.parts[1], attachment);
}

#[tokio::test]
async fn a_new_chat_naming_an_upload_another_machine_holds_is_refused_in_words_and_never_created() {
    // The image went to the machine the draft first named; the chat was then made here, which never had it.
    let fixture = Fixture::new();
    let thread_id = Uuid::now_v7();
    let mut params = client_create(&fixture, thread_id, Some(Uuid::now_v7()), "what's wrong here?");
    let attachment = ContentPart::Attachment { asset_id: Uuid::now_v7(), name: "clipboard.png".into(), media_type: "image/png".into(), size: 297_753, duration_ms: None };
    params.message.as_mut().unwrap().parts.push(attachment);
    let error = fixture.orchestrator.create_thread(params).await.unwrap_err();
    let problem = crate::problem::problem_from(&error);
    assert_eq!((problem.kind, problem.subject.as_deref()), (koko_protocol::rpc::ProblemKind::NotFound, Some("attachment")));
    assert_eq!(
        (problem.title.as_deref(), problem.hint.as_deref()),
        (Some("clipboard.png didn't upload"), Some("Its upload expired or never reached this machine. Attach it again."))
    );
    assert!(fixture.store.thread_get(thread_id).unwrap().is_none(), "no empty chat is left behind");
}

#[tokio::test]
async fn bad_image_attachments_become_readable_errors_and_the_session_carries_on() {
    // #535: an empty .png, a text file renamed .jpg and an unfetched
    // pointer file each send nothing to the model and read as a specific
    // error naming the file; a JPEG saved as .png is sent as JPEG; a valid
    // image is unaffected; the fixed file attaches again in the same
    // session because the failure never entered history as an image.
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    fixture.store.thread_upsert(&thread).unwrap();
    let (live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
    let assets = &fixture.orchestrator.inner.paths.assets;
    std::fs::create_dir_all(assets).unwrap();
    let encoded = |format: image::ImageFormat| {
        let source = image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(20, 12, image::Rgba([10, 120, 200, 255])));
        let mut bytes = std::io::Cursor::new(Vec::new());
        source.write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    };
    let attach = |name: &str, media_type: &str, bytes: &[u8]| {
        let id = Uuid::now_v7();
        std::fs::write(assets.join(id.to_string()), bytes).unwrap();
        let info =
            methods::AssetInfo { id, name: name.into(), media_type: media_type.into(), size: bytes.len() as u64, created_at: chrono::Utc::now() };
        fixture.store.asset_insert(&info).unwrap();
        ContentPart::Attachment { asset_id: id, name: name.into(), media_type: media_type.into(), size: info.size, duration_ms: None }
    };
    let pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 1234\n";
    let empty = attach("empty.png", "image/png", b"");
    let message = UserMessage {
        parts: vec![
            ContentPart::Text { text: "look at these".into() },
            empty.clone(),
            attach("notes.jpg", "image/jpeg", b"meeting notes, not a photo\n"),
            attach("unfetched.png", "image/png", pointer),
            attach("photo.png", "image/png", &encoded(image::ImageFormat::Jpeg)),
            attach("real.png", "image/png", &encoded(image::ImageFormat::Png)),
        ],
    };
    fixture.orchestrator.send(thread.id, message).await.unwrap();
    eventually(|| async { (!messages.lock().await.is_empty()).then_some(()) }).await;
    let delivered = messages.lock().await[0].clone();
    let texts: Vec<&str> = delivered
        .parts
        .iter()
        .filter_map(|part| match part {
            ContentPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(texts.iter().any(|text| text.contains("empty.png") && text.contains("empty")), "{texts:?}");
    assert!(texts.iter().any(|text| text.contains("notes.jpg") && text.contains("does not contain")), "{texts:?}");
    assert!(texts.iter().any(|text| text.contains("unfetched.png") && text.contains("fetch the real file first")), "{texts:?}");
    let images: Vec<&str> = delivered
        .parts
        .iter()
        .filter_map(|part| match part {
            ContentPart::Image { media_type, .. } => Some(media_type.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(images, ["image/jpeg", "image/png"], "the JPEG under a .png name is sent as JPEG, the valid PNG unchanged");
    // History holds the readable errors, never the bad image blocks.
    let stored = fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .find_map(|event| match event.payload {
            EventPayload::TurnStarted { message, .. } => Some(message),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        stored.parts.iter().filter(|part| matches!(part, ContentPart::Image { .. })).count(),
        2,
        "only the two decodable images were recorded: {:?}",
        stored.parts
    );
    fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
    // The same attachment, once its file is fixed, reads as an image in the
    // same session: the earlier failure poisoned nothing.
    let ContentPart::Attachment { asset_id, .. } = empty else { unreachable!() };
    std::fs::write(assets.join(asset_id.to_string()), encoded(image::ImageFormat::Png)).unwrap();
    let retry = UserMessage {
        parts: vec![
            ContentPart::Text { text: "fixed it".into() },
            ContentPart::Attachment { asset_id, name: "empty.png".into(), media_type: "image/png".into(), size: 0, duration_ms: None },
        ],
    };
    fixture.orchestrator.send(thread.id, retry).await.unwrap();
    eventually(|| async { (messages.lock().await.len() >= 2).then_some(()) }).await;
    assert!(
        matches!(&messages.lock().await[1].parts[1], ContentPart::Image { media_type, .. } if media_type == "image/png"),
        "{:?}",
        messages.lock().await[1].parts
    );
    fixture.orchestrator.shutdown().await;
}
