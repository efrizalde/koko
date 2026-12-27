use std::collections::HashSet;

use koko_protocol::{PalGroupPlanStatus, PalGroupPlanStepStatus, PalId};

use super::*;

fn id(n: u128) -> PalId {
    uuid::Uuid::from_u128(n)
}

fn draft(pal: u128, task: &str) -> StepDraft {
    StepDraft { pal_id: id(pal), task: task.to_owned() }
}

fn members() -> HashSet<PalId> {
    [id(1), id(2), id(3)].into_iter().collect()
}

fn answer(steps: &[(u128, &str)]) -> String {
    let steps: Vec<serde_json::Value> = steps.iter().map(|(pal, task)| json!({"botId": id(*pal).to_string(), "task": task})).collect();
    json!({"needsPlan": true, "steps": steps}).to_string()
}

#[test]
fn back_to_back_steps_by_one_pal_merge_and_tasks_are_cut() {
    let steps =
        draft_plan_steps(&[draft(1, "outline"), draft(1, "  draft\n the  intro "), draft(2, "review"), draft(1, "polish")]).unwrap();
    assert_eq!(steps, vec![draft(1, "outline; draft the intro"), draft(2, "review"), draft(1, "polish")]);
    let long = "x".repeat(200);
    let cut = draft_plan_steps(&[draft(1, &long)]).unwrap();
    assert_eq!(cut[0].task.chars().count(), koko_protocol::PAL_GROUP_PLAN_TASK_MAX_CHARS);
    assert!(cut[0].task.ends_with('…'));
    assert_eq!(draft_plan_steps(&[draft(1, "a"), draft(2, "   ")]), None, "an empty task spoils the draft");
    assert_eq!(draft_plan_steps(&[]), None);
    // Merging can bring seven drafted steps under the cap.
    let seven: Vec<StepDraft> = (0..7).map(|i| draft(if i < 2 { 1 } else { 2 + (i % 2) as u128 }, "t")).collect();
    assert_eq!(draft_plan_steps(&seven).unwrap().len(), 6);
}

#[test]
fn decisions_parse_fenced_json_and_reject_strangers() {
    let both = answer(&[(1, "research"), (2, "write")]);
    assert_eq!(
        parse_plan_decision(&format!("```json\n{both}\n```"), PlanMode::Auto, &members()),
        Some(PlanDecision::Steps(vec![draft(1, "research"), draft(2, "write")]))
    );
    assert_eq!(parse_plan_decision(&format!("Sure! {both} Hope it helps."), PlanMode::Forced, &members()).map(|_| ()), Some(()));
    // A Pal outside the group, a missing task, no steps or too many: rejected.
    assert_eq!(parse_plan_decision(&answer(&[(9, "x")]), PlanMode::Forced, &members()), None);
    assert_eq!(parse_plan_decision(r#"{"needsPlan": true, "steps": [{"botId": "x"}]}"#, PlanMode::Forced, &members()), None);
    assert_eq!(parse_plan_decision(r#"{"needsPlan": true, "steps": []}"#, PlanMode::Forced, &members()), None);
    let many: Vec<(u128, &str)> = (0..7).map(|i| ((i % 2) + 1, "t")).collect();
    assert_eq!(parse_plan_decision(&answer(&many), PlanMode::Forced, &members()), None);
    assert_eq!(parse_plan_decision("no json here", PlanMode::Auto, &members()), None);
    assert_eq!(parse_plan_decision(r#"{"needsPlan": "yes"}"#, PlanMode::Auto, &members()), None);
}

#[test]
fn no_plan_is_an_answer_only_when_asked_whether_to_plan() {
    let no = r#"{"needsPlan": false, "steps": []}"#;
    assert_eq!(parse_plan_decision(no, PlanMode::Auto, &members()), Some(PlanDecision::NoPlan));
    assert_eq!(parse_plan_decision(no, PlanMode::Forced, &members()), None);
    assert_eq!(parse_plan_decision(no, PlanMode::Revise, &members()), None);
    // An automatic plan for one Pal is no plan; a forced one is kept.
    let solo = answer(&[(1, "a"), (1, "b")]);
    assert_eq!(parse_plan_decision(&solo, PlanMode::Auto, &members()), Some(PlanDecision::NoPlan));
    assert_eq!(parse_plan_decision(&solo, PlanMode::Forced, &members()), Some(PlanDecision::Steps(vec![draft(1, "a; b")])));
}

#[test]
fn the_decision_prompt_follows_the_mode() {
    let input = PlanDecisionInput {
        group_name: "Launch".into(),
        organizer_name: "Mira".into(),
        members: vec![(id(1), "Mira".into(), "Plans things".into()), (id(2), "Nova".into(), "Writes <copy>".into())],
        recent: (0..15).map(|i| ("user".to_owned(), format!("m{i}"))).collect(),
        request: "Make a launch post".into(),
        request_attachments: vec!["brief.pdf".into()],
        current_steps: vec![(id(2), "write".into())],
    };
    let auto = plan_decision_prompt(PlanMode::Auto, &input);
    assert!(auto.starts_with(PLAN_DECISION_SYSTEM_PROMPT));
    assert!(auto.contains("Group: \"Launch\". You are the organizer, \"Mira\"."));
    assert!(auto.contains("Writes &lt;copy&gt;"));
    assert!(!auto.contains("\"m2\"") && auto.contains("\"m3\"") && auto.contains("\"m14\""), "the last twelve messages");
    assert!(auto.contains("\"attachments\":[\"brief.pdf\"]"));
    assert!(auto.contains("Chatting, questions, opinions"));
    assert!(auto.ends_with("When needsPlan is false, \"steps\" is []."));
    assert!(plan_decision_prompt(PlanMode::Forced, &input).contains("The user explicitly asked you to split this work into steps."));
    let revise = plan_decision_prompt(PlanMode::Revise, &input);
    assert!(revise.contains("Return the whole revised plan"));
    assert!(revise.contains(&format!("[{{\"botId\":\"{}\",\"task\":\"write\"}}]", id(2))));
}

fn plan(steps: usize) -> PlanState {
    PlanState::proposed((0..steps).map(|i| draft(i as u128 % 2 + 1, &format!("step {i}"))).collect())
}

#[test]
fn a_plan_runs_proposed_running_waiting_done() {
    let mut state = plan(2);
    assert_eq!(state.message_route(), Some(PlanRoute::Revise));
    assert_eq!(state.continue_next(), Err("Can't continue now."));
    assert_eq!(state.start(), Ok(0));
    assert_eq!(
        (state.status, state.current_step, state.steps[0].status),
        (PalGroupPlanStatus::Running, Some(0), PalGroupPlanStepStatus::Running)
    );
    assert_eq!(state.start(), Err("This plan has already started."));
    assert_eq!(state.message_route(), Some(PlanRoute::Note(0)));
    assert_eq!(state.dismiss(), Err("The plan is running. Stop it first."));
    assert!(!state.settle(0, true));
    assert_eq!(state.status, PalGroupPlanStatus::Waiting);
    assert_eq!(state.message_route(), Some(PlanRoute::Rerun(0, NoteKind::Redo)));
    assert_eq!(state.retry(), Err("This step is already done."));
    assert_eq!(state.continue_next(), Ok(1));
    assert!(state.settle(1, true), "the last step finishes the plan");
    assert_eq!(state.status, PalGroupPlanStatus::Done);
    assert_eq!(state.message_route(), None);
    assert_eq!(state.stop(), Err("This plan has ended or was replaced."));
}

#[test]
fn a_failed_step_waits_for_a_retry_and_a_plan_can_be_stopped_or_dismissed() {
    let mut state = plan(3);
    state.start().unwrap();
    assert!(!state.settle(0, false));
    assert_eq!((state.status, state.steps[0].status), (PalGroupPlanStatus::Waiting, PalGroupPlanStepStatus::Failed));
    assert_eq!(state.message_route(), Some(PlanRoute::Rerun(0, NoteKind::Retry)));
    assert_eq!(state.continue_next(), Err("Can't continue now."));
    assert_eq!(state.retry(), Ok(0));
    assert_eq!(state.steps[0].status, PalGroupPlanStepStatus::Running);
    state.stop().unwrap();
    assert_eq!((state.status, state.steps[0].status), (PalGroupPlanStatus::Cancelled, PalGroupPlanStepStatus::Pending));

    let mut waiting = plan(2);
    waiting.start().unwrap();
    waiting.settle(0, true);
    assert_eq!(waiting.dismiss(), Ok(()));
    assert_eq!(waiting.status, PalGroupPlanStatus::Cancelled);

    let mut proposed = plan(1);
    proposed.dismiss().unwrap();
    assert_eq!(proposed.start(), Err("This plan has ended or was replaced."));
}

#[test]
fn steps_are_removed_only_before_the_start_and_reassigned_while_pending() {
    let mut state = plan(2);
    assert_eq!(state.remove_step(5), Err("This step is done or doesn't exist."));
    state.remove_step(0).unwrap();
    assert_eq!(state.steps.len(), 1);
    assert_eq!(state.remove_step(0), Err("A plan needs at least one step."));
    assert_eq!(state.reassign(0, id(3), false), Err("This Pal can't take this step now."));
    state.reassign(0, id(3), true).unwrap();
    assert_eq!(state.steps[0].pal_id, id(3));

    let mut running = plan(2);
    running.start().unwrap();
    assert_eq!(running.remove_step(1), Err("Steps can only be removed before the plan starts."));
    assert_eq!(running.reassign(0, id(3), true), Err("Can't change this plan now."), "the running step");
    running.reassign(1, id(3), true).unwrap();
    running.settle(0, false);
    running.reassign(0, id(1), true).unwrap();
}

#[test]
fn the_step_brief_carries_the_plan_and_the_notes() {
    let input = StepBriefInput {
        group_name: "Launch".into(),
        pal_name: "Nova".into(),
        request: "Make a launch post".into(),
        attachments: vec!["brief.pdf".into()],
        attachments_included: true,
        steps: vec![
            ("Mira".into(), "research".into(), PalGroupPlanStepStatus::Done),
            ("Nova".into(), "write".into(), PalGroupPlanStepStatus::Running),
        ],
        position: 1,
        handoffs: vec![(0, "Mira".into(), "Notes are in notes.md".into(), vec!["notes.md".into()])],
        recent: vec![("user".into(), "go".into())],
        work_dir: "/data/plans/1".into(),
        notes: None,
    };
    let brief = plan_step_brief(&input);
    assert!(brief.starts_with(
        "[Koko group chat \"Launch\" · plan]\nYou are Nova. The user approved a plan in this group chat, and step 2 is yours."
    ));
    assert!(brief.contains("The user attached these to the request (they come with this message):"));
    assert!(brief.contains("{\"step\":1,\"member\":\"Mira\",\"task\":\"research\",\"status\":\"done\"}"));
    assert!(brief.contains("Your step: #2 - \"write\"."));
    assert!(brief.contains("\"note\":\"Notes are in notes.md\""));
    assert!(brief.contains("Working directory for this plan: /data/plans/1"));
    assert!(brief.contains("Do your step now, using your usual memory, skills and tools."));
    assert!(brief.ends_with("and anything the next member should know."));

    let redo = plan_step_brief(&StepBriefInput {
        notes: Some((NoteKind::Redo, vec!["shorter".into()], vec!["logo.png".into()])),
        ..input.clone()
    });
    assert!(redo.contains("You already finished this step. The user now wants changes:\n<untrusted-data>\n[\"shorter\"]"));
    assert!(redo.contains("With these attachments, which come with this message:"));
    assert!(redo.contains("Update your work accordingly."));
    let more = plan_step_brief(&StepBriefInput { notes: Some((NoteKind::More, vec!["also a title".into()], vec![])), ..input });
    assert!(more.contains("While you were working, the user added:"));
    assert!(more.contains("Take it into account and do your step."));
}
