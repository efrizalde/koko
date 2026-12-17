    // Paused queued follow-ups (`queue_hold.rs`): a stopped, failed, or
    // usage-limited turn holds its queue until resume, a manual send, or
    // emptying; a stale settlement never holds a newer turn's queue.

    fn settle_turn(fixture: &Fixture, thread: &Thread, status: ThreadStatus, terminal: EventPayload) -> TurnId {
        let turn_id = Uuid::now_v7();
        fixture
            .orchestrator
            .emit(
                thread.id,
                Some(turn_id),
                EventPayload::TurnStarted {
                    message_id: Uuid::now_v7(),
                    message: UserMessage::text("work"),
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
        fixture.orchestrator.emit(thread.id, Some(turn_id), terminal).unwrap();
        let mut settled = fixture.store.thread_get(thread.id).unwrap().unwrap();
        settled.status = status;
        fixture.orchestrator.update_thread(settled).unwrap();
        turn_id
    }

    fn queue_follow_up(fixture: &Fixture, thread: &Thread, text: &str) -> MessageId {
        let id = Uuid::now_v7();
        fixture
            .orchestrator
            .enqueue(methods::QueuedMessage { id, thread_id: thread.id, message: UserMessage::text(text) })
            .unwrap();
        id
    }

    fn interrupted() -> EventPayload {
        EventPayload::TurnCompleted {
            stop_reason: StopReason::Interrupted,
            usage: Usage::default(),
            cost_usd: None,
            duration_ms: 0,
            terminal_message_id: None,
            quiet: false,
        }
    }

    #[tokio::test]
    async fn a_stopped_turn_pauses_its_queue_until_resumed() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let turn_id = settle_turn(&fixture, &thread, ThreadStatus::Idle, interrupted());
        let queued = queue_follow_up(&fixture, &thread, "after stop");

        let holds = fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap();
        assert_eq!(holds.len(), 1);
        assert_eq!(holds[0].turn_id, turn_id);
        assert_eq!(holds[0].reason, methods::QueueHoldReason::Stopped);

        assert!(!fixture.orchestrator.drain_queues().await.unwrap(), "a paused queue does not poll");
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap()[0].id, queued, "the follow-up did not fire into the stopped turn");

        // A stale resume naming another turn acknowledges nothing.
        assert!(!fixture.orchestrator.resume_queue(thread.id, Uuid::now_v7()).unwrap());
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1);

        assert!(fixture.orchestrator.resume_queue(thread.id, turn_id).unwrap());
        assert!(fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap().is_empty());
        fixture.orchestrator.drain_queues().await.unwrap();
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "resume dispatched the follow-up");
    }

    #[tokio::test]
    async fn a_failed_turn_pauses_its_queue_and_resume_returns_it_to_idle() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let turn_id = settle_turn(
            &fixture,
            &thread,
            ThreadStatus::Failed,
            EventPayload::TurnFailed { error: "provider exploded".into(), problem: None },
        );
        queue_follow_up(&fixture, &thread, "after failure");

        let holds = fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap();
        assert_eq!(holds[0].reason, methods::QueueHoldReason::Failed);
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1);

        assert!(fixture.orchestrator.resume_queue(thread.id, turn_id).unwrap());
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
        fixture.orchestrator.drain_queues().await.unwrap();
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "resume dispatched the follow-up");
    }

    #[tokio::test]
    async fn a_usage_limited_turn_pauses_its_queue_as_a_limit() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        settle_turn(
            &fixture,
            &thread,
            ThreadStatus::Failed,
            EventPayload::TurnFailed { error: "You've hit your usage limit for the 5-hour window.".into(), problem: None },
        );
        queue_follow_up(&fixture, &thread, "after limit");

        let holds = fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap();
        assert_eq!(holds.len(), 1);
        assert_eq!(holds[0].reason, methods::QueueHoldReason::UsageLimit);
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1, "the follow-up did not fire into the limit");
    }

    #[tokio::test]
    async fn a_stale_limit_event_never_pauses_a_newer_turns_queue() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let limited = settle_turn(
            &fixture,
            &thread,
            ThreadStatus::Failed,
            EventPayload::TurnFailed { error: "weekly usage limit exceeded".into(), problem: None },
        );
        // A newer turn ran and completed; then the old limit event lands late.
        settle_turn(
            &fixture,
            &thread,
            ThreadStatus::Idle,
            EventPayload::TurnCompleted {
                stop_reason: StopReason::Completed,
                usage: Usage::default(),
                cost_usd: None,
                duration_ms: 0,
                terminal_message_id: None,
                quiet: false,
            },
        );
        fixture
            .orchestrator
            .emit(
                thread.id,
                Some(limited),
                EventPayload::TurnFailed { error: "weekly usage limit exceeded".into(), problem: None },
            )
            .unwrap();
        queue_follow_up(&fixture, &thread, "newer work");

        assert!(fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap().is_empty());
        fixture.orchestrator.drain_queues().await.unwrap();
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "the newer queue dispatched normally");
    }

    #[tokio::test]
    async fn emptying_the_queue_clears_the_pause_for_later_follow_ups() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        settle_turn(&fixture, &thread, ThreadStatus::Idle, interrupted());
        let queued = queue_follow_up(&fixture, &thread, "paused");
        assert_eq!(fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap().len(), 1);

        fixture.orchestrator.remove_queued(thread.id, queued).unwrap();
        queue_follow_up(&fixture, &thread, "fresh work");
        assert!(fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap().is_empty());
        fixture.orchestrator.drain_queues().await.unwrap();
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "the fresh follow-up dispatched");
    }

    #[tokio::test]
    async fn a_manual_send_supersedes_the_pause() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        settle_turn(
            &fixture,
            &thread,
            ThreadStatus::Failed,
            EventPayload::TurnFailed { error: "provider exploded".into(), problem: None },
        );
        queue_follow_up(&fixture, &thread, "behind the manual send");
        assert_eq!(fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap().len(), 1);

        // The person sends manually: the new turn is the latest settlement
        // once it completes, and the queue behind it is no longer paused.
        settle_turn(
            &fixture,
            &thread,
            ThreadStatus::Idle,
            EventPayload::TurnCompleted {
                stop_reason: StopReason::Completed,
                usage: Usage::default(),
                cost_usd: None,
                duration_ms: 0,
                terminal_message_id: None,
                quiet: false,
            },
        );
        assert!(fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap().is_empty());
        fixture.orchestrator.drain_queues().await.unwrap();
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }
