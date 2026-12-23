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
            .enqueue(methods::QueuedMessage { id, thread_id: thread.id, message: UserMessage::text(text), paused: false })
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
            EventPayload::TurnFailed { error: "provider exploded".into(), problem: None, usage: None, cost_usd: None },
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
            EventPayload::TurnFailed { error: "You've hit your usage limit for the 5-hour window.".into(), problem: None, usage: None, cost_usd: None },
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
            EventPayload::TurnFailed { error: "weekly usage limit exceeded".into(), problem: None, usage: None, cost_usd: None },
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
                EventPayload::TurnFailed { error: "weekly usage limit exceeded".into(), problem: None, usage: None, cost_usd: None },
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
            EventPayload::TurnFailed { error: "provider exploded".into(), problem: None, usage: None, cost_usd: None },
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

    fn started_message_ids(fixture: &Fixture, thread: &Thread) -> Vec<MessageId> {
        fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                EventPayload::TurnStarted { message_id, .. } => Some(message_id),
                _ => None,
            })
            .collect()
    }

    /// The dispatched turn settles (the fixture has no provider, so it
    /// fails), then completes normally on the record, so neither a live
    /// turn nor a whole-queue hold stands between the next drain and
    /// the queue.
    async fn complete_latest_turn(fixture: &Fixture, thread: &Thread) {
        let turn_id = fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .into_iter()
            .rev()
            .find_map(|event| matches!(event.payload, EventPayload::TurnStarted { .. }).then_some(event.turn_id).flatten())
            .unwrap();
        for _ in 0..500 {
            let settled = fixture.store.events_for_thread(thread.id).unwrap().into_iter().any(|event| {
                event.turn_id == Some(turn_id)
                    && matches!(event.payload, EventPayload::TurnFailed { .. } | EventPayload::TurnCompleted { .. })
            });
            if settled {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        fixture
            .orchestrator
            .emit(
                thread.id,
                Some(turn_id),
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 0,
                    terminal_message_id: None,
                    quiet: false,
                },
            )
            .unwrap();
        let mut current = fixture.store.thread_get(thread.id).unwrap().unwrap();
        current.status = ThreadStatus::Idle;
        fixture.orchestrator.update_thread(current).unwrap();
    }

    #[tokio::test]
    async fn pausing_the_middle_follow_up_lets_the_others_send_in_order() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let first = queue_follow_up(&fixture, &thread, "first");
        let middle = queue_follow_up(&fixture, &thread, "middle");
        let third = queue_follow_up(&fixture, &thread, "third");

        fixture.orchestrator.set_queued_paused(thread.id, middle, true).unwrap();
        // Idempotent: pausing again changes nothing and emits no error.
        fixture.orchestrator.set_queued_paused(thread.id, middle, true).unwrap();
        let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queued.iter().map(|item| (item.id, item.paused)).collect::<Vec<_>>(), vec![(first, false), (middle, true), (third, false)]);

        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(started_message_ids(&fixture, &thread), vec![first]);
        complete_latest_turn(&fixture, &thread).await;
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(started_message_ids(&fixture, &thread), vec![first, third], "the third passed the paused middle");
        let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!((queued[0].id, queued[0].paused), (middle, true), "the paused row stayed queued and labelled");

        // Nothing dispatchable remains: the worker does not poll it.
        complete_latest_turn(&fixture, &thread).await;
        assert!(!fixture.orchestrator.drain_queues().await.unwrap());
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1);

        // Resuming sends it at the next dispatch opportunity.
        fixture.orchestrator.set_queued_paused(thread.id, middle, false).unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(started_message_ids(&fixture, &thread), vec![first, third, middle]);
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn edit_move_merge_and_delete_never_transfer_a_pause() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let first = queue_follow_up(&fixture, &thread, "first");
        let second = queue_follow_up(&fixture, &thread, "second");
        let third = queue_follow_up(&fixture, &thread, "third");
        fixture.orchestrator.set_queued_paused(thread.id, second, true).unwrap();

        // An edit that sends no pause flag (an older client) keeps it.
        fixture
            .orchestrator
            .update_queued(methods::QueuedMessage { id: second, thread_id: thread.id, message: UserMessage::text("second, edited"), paused: false })
            .unwrap();
        let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert!(queued[1].paused && queued[1].message.plain_text() == "second, edited");

        // Moving the paused row carries its pause; neighbors stay unpaused.
        fixture.orchestrator.move_queued(thread.id, second, third).unwrap();
        let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queued.iter().map(|item| (item.id, item.paused)).collect::<Vec<_>>(), vec![(first, false), (third, false), (second, true)]);

        // Merging across a pause difference refuses instead of unpausing
        // the paused row or pausing the unpaused one.
        assert!(fixture.orchestrator.merge_queued(thread.id, second, third).is_err());
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 3);

        // Two paused rows merge and stay paused.
        fixture.orchestrator.set_queued_paused(thread.id, third, true).unwrap();
        fixture.orchestrator.merge_queued(thread.id, second, third).unwrap();
        let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queued.iter().map(|item| (item.id, item.paused)).collect::<Vec<_>>(), vec![(first, false), (third, true)]);

        // Deleting a paused row leaves its neighbor exactly as it was.
        fixture.orchestrator.remove_queued(thread.id, third).unwrap();
        let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queued.iter().map(|item| (item.id, item.paused)).collect::<Vec<_>>(), vec![(first, false)]);
    }

    #[tokio::test]
    async fn resuming_the_whole_queue_keeps_individual_pauses() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let turn_id = settle_turn(&fixture, &thread, ThreadStatus::Idle, interrupted());
        let paused = queue_follow_up(&fixture, &thread, "not yet");
        let ready = queue_follow_up(&fixture, &thread, "ready");
        fixture.orchestrator.set_queued_paused(thread.id, paused, true).unwrap();

        // The whole queue is held, so even the ready row waits.
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 2);

        assert!(fixture.orchestrator.resume_queue(thread.id, turn_id).unwrap());
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(started_message_ids(&fixture, &thread).last(), Some(&ready), "only the unpaused row dispatched");
        let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queued.iter().map(|item| (item.id, item.paused)).collect::<Vec<_>>(), vec![(paused, true)]);
    }

    #[tokio::test]
    async fn a_row_already_sending_can_no_longer_be_paused() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let first = queue_follow_up(&fixture, &thread, "sending");
        assert_eq!(fixture.orchestrator.claim_queue_head(thread.id, first).unwrap(), Some(first));
        assert!(fixture.orchestrator.set_queued_paused(thread.id, first, true).is_err());
        assert!(!fixture.store.queue_list(Some(thread.id)).unwrap()[0].paused);
        // A row that is not queued refuses rather than inventing one.
        assert!(fixture.orchestrator.set_queued_paused(thread.id, Uuid::now_v7(), true).is_err());
    }
