use super::*;

fn input() -> PromptInput {
    PromptInput {
        name: "Mira".into(),
        description: "Research partner".into(),
        soul: "# Identity\nYou are Mira.".into(),
        user_context: "Prefers short answers.".into(),
        system_prompt: String::new(),
        capabilities: PalCapabilities::default(),
        home_dir: "/data/pals/mira".into(),
        roster: Vec::new(),
        skills: Vec::new(),
        browser: true,
        guests: false,
        memory: Some("## Pal Memory\n# Memory Index".into()),
        group_instructions: None,
    }
}

#[test]
fn identity_comes_first_and_the_user_profile_last() {
    let text = build(&input());
    assert!(text.starts_with("# Identity\nYou are Mira."));
    assert!(text.trim_end().ends_with("## User Profile\nPrefers short answers."));
    let framing = text.find("Active Koko Pal profile: Mira.").unwrap();
    let memory = text.find("## Pal Memory").unwrap();
    assert!(text.find("## Finish the job").unwrap() < framing && framing < memory);
    assert!(text.contains("`/data/pals/mira` is your Home"));
}

#[test]
fn capability_switches_drop_their_guidance() {
    let mut off = input();
    off.capabilities = PalCapabilities {
        memory: false,
        tasks: false,
        automations: false,
        own_skills: false,
        browser: false,
        ..PalCapabilities::default()
    };
    let text = build(&off);
    assert!(!text.contains("## You remember things") && !text.contains("## Pal Memory"));
    assert!(!text.contains("koko_agent_delegate") && !text.contains("koko_schedule_propose"));
    assert!(!text.contains("## You can turn methods into skills"));
    let on = build(&input());
    assert!(!text.contains("koko_browser_"));
    assert!(on.contains("`ask_password`") && !on.contains("Other people write"));
    let guests = build(&PromptInput { guests: true, ..input() });
    assert!(guests.contains("koko_browser_") && guests.contains("nobody signs in") && !guests.contains("ask_password"));
    assert!(!build(&PromptInput { browser: false, ..input() }).contains("koko_browser_"), "browser use is off");
    assert!(on.contains("koko_agent_delegate") && on.contains("koko_schedule_propose") && on.contains("koko_memory"));
}

#[test]
fn an_empty_soul_falls_back_to_the_description_then_a_default() {
    let mut empty = input();
    empty.soul = "  ".into();
    assert!(build(&empty).starts_with("Research partner"));
    empty.description.clear();
    assert!(build(&empty).starts_with("You are Mira, an intelligent AI assistant running as a Koko Pal."));
}

#[test]
fn the_roster_names_each_teammate_and_its_conversation() {
    let mut with_mates = input();
    let thread = uuid::Uuid::now_v7();
    with_mates.roster = vec![
        Teammate { id: uuid::Uuid::now_v7(), name: "Rex".into(), description: "Reviews\n code".into(), thread_id: Some(thread) },
        Teammate { id: uuid::Uuid::now_v7(), name: "Ivy".into(), description: String::new(), thread_id: None },
    ];
    let text = build(&with_mates);
    assert!(text.contains(&format!("- Rex (conversation `{thread}`): Reviews code")));
    assert!(text.contains("- Ivy (no conversation yet)"));
    with_mates.capabilities.tasks = false;
    assert!(!build(&with_mates).contains("## Your teammates"), "no roster without task tools");
}

#[test]
fn the_user_system_prompt_and_skills_follow_the_framing() {
    let mut extra = input();
    extra.system_prompt = "Always answer in Indonesian.".into();
    extra.skills = vec![OwnSkill { name: "weekly-recap".into(), description: "How to write the weekly recap".into() }];
    let text = build(&extra);
    let framing = text.find("Active Koko Pal profile").unwrap();
    let custom = text.find("Always answer in Indonesian.").unwrap();
    let skills = text.find("## Skills you already have\n- weekly-recap: How to write the weekly recap").unwrap();
    assert!(framing < custom && custom < skills);
}

#[test]
fn the_prompt_never_exceeds_the_bridge_limit() {
    let mut huge = input();
    huge.soul = "\u{4F60}".repeat(12_000);
    huge.user_context = "\u{597D}".repeat(12_000);
    huge.system_prompt = "\u{554A}".repeat(12_000);
    let text = build(&huge);
    assert!(text.len() <= MAX_PROMPT_BYTES + 64, "{} bytes", text.len());
    assert!(text.ends_with("(Cut to fit. The rest is in the Pal's folder.)"));
}

#[test]
fn copy_has_no_em_dash() {
    let text = build(&input()) + &generated_soul("Mira", "Research partner");
    assert!(!text.contains('\u{2014}') && !text.contains(" -- "));
}
