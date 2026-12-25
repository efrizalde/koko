use koko_protocol::{
    MemoryScope, PAL_PACKAGE_FILE_MAX_BYTES, PAL_PACKAGE_FORMAT, PAL_PACKAGE_FORMAT_VERSION, PAL_PACKAGE_MAX_BYTES, PalAvatar, PalGapKind,
    PalPackage, PalPackageEncoding, PalPackageFile, PalPackageRoutine, PalsCreateParams, PalsUpdateParams, ScheduleTiming,
};
use koko_store::Store;

use super::super::PalService;
use super::*;

struct Setup {
    _dir: crate::network::testutil::TempDir,
    service: PalService,
}

fn setup(name: &str) -> Setup {
    let dir = crate::network::testutil::TempDir::new(name);
    let store = Store::open_in_memory().unwrap();
    let service = PalService::for_tests(store, dir.path());
    Setup { _dir: dir, service }
}

/// The smallest valid PNG header, enough for the type check.
fn png() -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    bytes.extend_from_slice(&[0; 32]);
    bytes
}

fn routine(name: &str, enabled: bool) -> PalPackageRoutine {
    PalPackageRoutine {
        name: name.into(),
        prompt: format!("Run {name}"),
        timing: ScheduleTiming::Daily { time: "09:00".into() },
        time_zone: "Asia/Jakarta".into(),
        enabled,
    }
}

/// A hand-made package with `files` and their checksums.
fn package(version: &str, files: &[(&str, &[u8])], routines: Vec<PalPackageRoutine>) -> PalPackage {
    let mut package = PalPackage {
        format: PAL_PACKAGE_FORMAT.into(),
        format_version: PAL_PACKAGE_FORMAT_VERSION,
        package_id: "pal-scout".into(),
        package_version: version.into(),
        name: "Scout".into(),
        description: "Finds things".into(),
        avatar: Some(PalAvatar::Emoji { emoji: "\u{1F50D}".into() }),
        hue: Some(200),
        capabilities: Default::default(),
        welcome: Some("Hi, I'm Scout.".into()),
        routines,
        files: Vec::new(),
        integrity: Default::default(),
        created_at: None,
    };
    for (path, bytes) in files {
        let (encoding, content) = match std::str::from_utf8(bytes) {
            Ok(text) if !path.starts_with("avatar.") => (PalPackageEncoding::Utf8, text.to_string()),
            _ => (PalPackageEncoding::Base64, base64::engine::general_purpose::STANDARD.encode(bytes)),
        };
        package.integrity.insert(path.to_string(), sha256_hex(bytes));
        package.files.push(PalPackageFile { path: path.to_string(), encoding, content });
    }
    package
}

fn text(package: &PalPackage) -> String {
    serde_json::to_string(package).unwrap()
}

fn error_of(result: PalResult<ParsedPackage>) -> String {
    match result {
        Ok(_) => panic!("the package was accepted"),
        Err(error) => error.to_string(),
    }
}

#[test]
fn a_pal_round_trips_through_a_package_without_what_it_knows_about_you() {
    let source = setup("pkg-source");
    let pal = source
        .service
        .create(PalsCreateParams {
            name: "Mira".into(),
            description: "Helps with research".into(),
            soul: "# Identity\nYou are Mira, curious and brief.".into(),
            user_context: "The user is called Ef.".into(),
            ..Default::default()
        })
        .unwrap();
    let pal = source
        .service
        .update(PalsUpdateParams {
            pal_id: pal.id,
            expected_version: pal.version,
            system_prompt: Some("Answer in English.".into()),
            ..Default::default()
        })
        .unwrap();
    let pal =
        source.service.set_avatar(pal.id, pal.version, "image/png", &base64::engine::general_purpose::STANDARD.encode(png())).unwrap();
    let home = source.service.home(pal.id);
    std::fs::create_dir_all(home.join("skills/digest/scripts")).unwrap();
    std::fs::write(home.join("skills/digest/SKILL.md"), "---\nname: Digest\ndescription: Sum up a page\n---\nSteps.").unwrap();
    std::fs::write(home.join("skills/digest/scripts/run.sh"), "echo hi\n").unwrap();
    let scope = MemoryScope::Pal { pal_id: pal.id };
    source
        .service
        .memory()
        .import_entry(scope, "feedback_short_answers.md", "---\ntitle: Short answers\n---\nKeep answers short.")
        .unwrap();

    let (built, gaps) =
        source.service.build_package(pal.id, true, false, vec![routine("Morning note", true)], PackageUse::Package).unwrap();
    assert!(gaps.is_empty(), "{gaps:?}");
    assert!(built.files.iter().all(|file| file.path != "memories/USER.md"), "what the Pal knows about you stays home unless asked");
    assert!(built.routines.iter().all(|routine| !routine.enabled), "a package's routines are off");
    assert!(built.capabilities.memory && built.integrity.len() == built.files.len());

    let parsed = parse_package_text(&text(&built), PackageUse::Package).unwrap();
    let summary = summarize(&parsed, None);
    assert_eq!((summary.name.as_str(), summary.memories, summary.has_image, summary.has_system_prompt), ("Mira", 1, true, true));
    assert_eq!(summary.skills.len(), 1);
    assert_eq!((summary.skills[0].name.as_str(), summary.skills[0].files), ("Digest", 2));
    assert!(!summary.includes_user_context);

    let target = setup("pkg-target");
    let installed = target.service.install_parsed(&parsed, PackageUse::Package, None).unwrap();
    assert!(installed.gaps.is_empty(), "{:?}", installed.gaps);
    let made = installed.pal;
    assert_eq!(made.profile.name, "Mira");
    assert_eq!(made.profile.soul, "# Identity\nYou are Mira, curious and brief.");
    assert_eq!(made.profile.system_prompt, "Answer in English.");
    assert_eq!(made.profile.user_context, "");
    assert!(matches!(made.profile.avatar, PalAvatar::Image { .. }));
    assert_eq!(target.service.avatar(made.id).unwrap().mime, "image/png");
    let new_home = target.service.home(made.id);
    assert_eq!(std::fs::read_to_string(new_home.join("skills/digest/scripts/run.sh")).unwrap(), "echo hi\n");
    let entry = target.service.memory().read(MemoryScope::Pal { pal_id: made.id }, "feedback_short_answers").unwrap();
    assert_eq!(entry.body, "Keep answers short.");
    assert_eq!(installed.routines.len(), 1);
    assert!(!installed.routines[0].enabled);
    let origin = target.service.package_origin(made.id).unwrap();
    assert_eq!(origin.package_id, "pal-mira");
    assert_eq!(target.service.installed_from("pal-mira").unwrap().unwrap().pal_id, made.id);

    // Installing again names the second copy apart.
    let again = target.service.install_parsed(&parsed, PackageUse::Package, None).unwrap();
    assert_eq!(again.pal.profile.name, "Mira 2");
    assert!(again.gaps.iter().any(|gap| gap.kind == PalGapKind::Profile));
}

#[test]
fn what_the_pal_knows_about_you_travels_only_when_asked_and_secrets_never() {
    let s = setup("pkg-user");
    let pal = s
        .service
        .create(PalsCreateParams { name: "Nova".into(), user_context: "Lives in BSD City.".into(), ..Default::default() })
        .unwrap();
    let scope = MemoryScope::Pal { pal_id: pal.id };
    // A hand-written entry that carries a token: the memory tool would refuse it, an export leaves it out.
    let dir = s.service.memory().scope_dir(scope);
    std::fs::create_dir_all(&dir).unwrap();
    let token = format!("xoxb-{}", "1a".repeat(12));
    std::fs::write(dir.join("reference_slack.md"), format!("---\ntitle: Slack\n---\nThe token is {token}.")).unwrap();
    let (built, gaps) = s.service.build_package(pal.id, true, true, Vec::new(), PackageUse::Package).unwrap();
    assert!(built.files.iter().any(|file| file.path == "memories/USER.md"));
    assert!(built.files.iter().all(|file| file.path != "memories/reference_slack.md"));
    assert!(gaps.iter().any(|gap| gap.kind == PalGapKind::Memory && gap.item == "memories/reference_slack.md"));
    let parsed = parse_package_text(&text(&built), PackageUse::Package).unwrap();
    assert!(summarize(&parsed, None).includes_user_context);

    // A package that carries the token anyway is refused whole.
    let forged = package("1.0.0", &[("memories/reference_slack.md", format!("The token is {token}.").as_bytes())], Vec::new());
    assert!(error_of(parse_package(forged, PackageUse::Package)).contains("refused"));
}

#[test]
fn a_damaged_package_is_refused_before_anything_is_installed() {
    let good = package("1.0.0", &[("SOUL.md", b"You are Scout."), ("skills/find/SKILL.md", b"Find things.")], Vec::new());
    assert!(parse_package(good.clone(), PackageUse::Package).is_ok());

    let mut tampered = good.clone();
    tampered.files[0].content = "You are someone else.".into();
    assert!(error_of(parse_package(tampered, PackageUse::Package)).contains("does not match its checksum"));

    let mut unlisted = good.clone();
    unlisted.integrity.remove("SOUL.md");
    assert!(error_of(parse_package(unlisted, PackageUse::Package)).contains("has no checksum"));

    let mut phantom = good.clone();
    phantom.integrity.insert("knowledge/ghost.md".into(), sha256_hex(b"boo"));
    assert!(error_of(parse_package(phantom, PackageUse::Package)).contains("does not bring it"));

    for path in ["../SOUL.md", "/etc/passwd", "skills/find/../../x.md", "config.json", "skills/Find/SKILL.md", "skills/find/.hidden"] {
        let bad = package("1.0.0", &[(path, b"x")], Vec::new());
        assert!(error_of(parse_package(bad, PackageUse::Package)).contains("may not bring"), "{path}");
    }
    let no_skill_file = package("1.0.0", &[("skills/find/notes.md", b"x")], Vec::new());
    assert!(error_of(parse_package(no_skill_file, PackageUse::Package)).contains("no SKILL.md"));

    let mut wrong_format = good.clone();
    wrong_format.format = "other.bot".into();
    assert!(error_of(parse_package(wrong_format, PackageUse::Package)).contains("not a Koko Pal package"));
    let mut newer = good;
    newer.format_version = PAL_PACKAGE_FORMAT_VERSION + 1;
    assert!(error_of(parse_package(newer, PackageUse::Package)).contains("newer Koko"));
    assert!(error_of(parse_package_text("{ not json", PackageUse::Package)).contains("not a Koko Pal package"));
}

#[test]
fn packages_and_their_files_are_size_capped() {
    let big = vec![b'a'; PAL_PACKAGE_FILE_MAX_BYTES + 1];
    let too_big = package("1.0.0", &[("skills/find/SKILL.md", big.as_slice())], Vec::new());
    assert!(error_of(parse_package(too_big, PackageUse::Package)).contains("the limit is"));
    let huge = " ".repeat(PAL_PACKAGE_MAX_BYTES + 1);
    assert!(error_of(parse_package_text(&huge, PackageUse::Package)).contains("the limit is"));
    let long_welcome = PalPackage { welcome: Some("w".repeat(401)), ..package("1.0.0", &[], Vec::new()) };
    assert!(error_of(parse_package(long_welcome, PackageUse::Package)).contains("welcome"));

    // An export leaves an oversized skill out and says so.
    let s = setup("pkg-caps");
    let pal = s.service.create(PalsCreateParams { name: "Ivy".into(), ..Default::default() }).unwrap();
    let home = s.service.home(pal.id);
    std::fs::create_dir_all(home.join("skills/huge")).unwrap();
    std::fs::write(home.join("skills/huge/SKILL.md"), "Huge.").unwrap();
    std::fs::write(home.join("skills/huge/data.txt"), &big).unwrap();
    std::fs::create_dir_all(home.join("skills/small")).unwrap();
    std::fs::write(home.join("skills/small/SKILL.md"), "Small.").unwrap();
    let (built, gaps) = s.service.build_package(pal.id, false, false, Vec::new(), PackageUse::Package).unwrap();
    assert!(built.files.iter().all(|file| !file.path.starts_with("skills/huge/")), "the whole skill stays out");
    assert!(built.files.iter().any(|file| file.path == "skills/small/SKILL.md"));
    assert!(gaps.iter().any(|gap| gap.kind == PalGapKind::Skill && gap.item == "skills/huge"));
}

#[test]
fn a_package_routine_must_arrive_switched_off() {
    let on = package("1.0.0", &[], vec![routine("Morning note", true)]);
    assert!(error_of(parse_package(on.clone(), PackageUse::Package)).contains("switched off"));
    // A move keeps the user's own choice.
    assert!(parse_package(on, PackageUse::Transfer).is_ok());
}

#[test]
fn an_update_keeps_the_users_edits_and_brings_the_rest() {
    let s = setup("pkg-update");
    let v1 = package(
        "1.0.0",
        &[
            ("SOUL.md", b"You are Scout, v1."),
            ("skills/find/SKILL.md", b"Find v1."),
            ("skills/old/SKILL.md", b"Old skill."),
            ("knowledge/sources.md", b"# Sources\nUse the library."),
        ],
        vec![routine("Morning note", false)],
    );
    let parsed = parse_package(v1, PackageUse::Package).unwrap();
    let pal = s.service.install_parsed(&parsed, PackageUse::Package, None).unwrap().pal;
    let home = s.service.home(pal.id);
    let scope = MemoryScope::Pal { pal_id: pal.id };
    assert_eq!(s.service.memory().read(scope, "reference_sources").unwrap().summary.title, "Sources");

    // The user rewrites the soul, edits a skill, tells the Pal about themselves and saves a memory.
    let pal = s
        .service
        .update(PalsUpdateParams {
            pal_id: pal.id,
            expected_version: pal.version,
            soul: Some("You are my Scout.".into()),
            user_context: Some("Ef likes short answers.".into()),
            ..Default::default()
        })
        .unwrap();
    std::fs::write(home.join("skills/find/SKILL.md"), "Find, my way.").unwrap();
    s.service.memory().import_entry(scope, "user_role.md", "---\ntitle: Role\n---\nEf is a mobile engineer.").unwrap();

    let v2 = package(
        "1.1.0",
        &[
            ("SOUL.md", b"You are Scout, v2."),
            ("skills/find/SKILL.md", b"Find v2."),
            ("skills/new/SKILL.md", b"New skill."),
            ("knowledge/sources.md", b"# Sources\nUse the library and the web."),
        ],
        vec![routine("Morning note", false), routine("Evening note", false)],
    );
    let v2 = PalPackage { description: "Finds things fast".into(), ..v2 };
    let parsed = parse_package(v2, PackageUse::Package).unwrap();
    let outcome = s.service.update_parsed(pal.id, &parsed).unwrap();
    let after = s.service.get(pal.id).unwrap();
    assert_eq!(after.profile.soul, "You are my Scout.", "the user's soul stays");
    assert_eq!(after.profile.user_context, "Ef likes short answers.");
    assert_eq!(after.profile.description, "Finds things fast", "an untouched field updates");
    assert!(outcome.kept.contains(&"soul".to_string()) && outcome.kept.contains(&"skills/find/SKILL.md".to_string()));
    assert!(outcome.updated.contains(&"description".to_string()));
    assert_eq!(std::fs::read_to_string(home.join("skills/find/SKILL.md")).unwrap(), "Find, my way.");
    assert_eq!(std::fs::read_to_string(home.join("skills/new/SKILL.md")).unwrap(), "New skill.");
    assert!(!home.join("skills/old/SKILL.md").exists(), "an untouched skill the package dropped goes");
    assert_eq!(s.service.memory().read(scope, "reference_sources").unwrap().body, "# Sources\nUse the library and the web.");
    assert!(s.service.memory().read(scope, "user_role").is_ok(), "the Pal's memory stays");
    assert_eq!(outcome.new_routines.iter().map(|routine| routine.name.as_str()).collect::<Vec<_>>(), vec!["Evening note"]);
    assert_eq!(after.profile.capabilities, pal.profile.capabilities, "capabilities are the user's");
    assert_eq!(s.service.package_origin(pal.id).unwrap().package_version, "1.1.0");

    // The same version again, or an older one, is refused.
    assert!(matches!(s.service.update_parsed(pal.id, &parsed), Err(PalError::Conflict(_))));
    let older = parse_package(package("1.0.5", &[], Vec::new()), PackageUse::Package).unwrap();
    assert!(matches!(s.service.update_parsed(pal.id, &older), Err(PalError::Conflict(_))));
    // A Pal not installed from a package has nothing to update.
    let own = s.service.create(PalsCreateParams { name: "Own".into(), ..Default::default() }).unwrap();
    assert!(matches!(s.service.update_parsed(own.id, &parsed), Err(PalError::Invalid(_))));
}

#[test]
fn versions_compare_by_number() {
    use std::cmp::Ordering::*;
    assert_eq!(compare_versions("1.10.0", "1.9.3"), Greater);
    assert_eq!(compare_versions("2.0", "2.0.0"), Equal);
    assert_eq!(compare_versions("0.9.0", "1.0.0"), Less);
    assert_eq!(package_file_name("Mira: notes/2"), "Mira notes2.kokopal");
    assert_eq!(slug_of("Héllo Wörld!"), "pal-h-llo-w-rld");
}
