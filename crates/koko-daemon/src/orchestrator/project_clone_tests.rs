// Included into the parent fixture module: clone a repository into a new project (#461).

fn clone_origin(base: &std::path::Path) -> String {
    let origin = base.join("origin-repo");
    std::fs::create_dir_all(&origin).unwrap();
    let git = |args: &[&str]| assert!(std::process::Command::new("git").args(args).current_dir(&origin).status().unwrap().success());
    git(&["init", "-q", "-b", "main"]);
    git(&["config", "user.email", "t@example.com"]);
    git(&["config", "user.name", "T"]);
    std::fs::write(origin.join("README.md"), "hello\n").unwrap();
    git(&["add", "-A"]);
    git(&["commit", "-q", "-m", "one"]);
    format!("file://{}", origin.display())
}

async fn settled_clone(o: &Orchestrator, id: &str) -> methods::ProjectClone {
    for _ in 0..600 {
        let clone = o.clone_list().into_iter().find(|clone| clone.id == id).unwrap();
        if clone.status != methods::ProjectCloneStatus::Cloning {
            return clone;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("the clone did not settle");
}

#[tokio::test]
async fn a_cloned_repository_becomes_a_project_and_a_cancelled_one_leaves_nothing() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let base = std::env::temp_dir().join(format!("koko-project-clone-{}", Uuid::now_v7()));
    std::fs::create_dir_all(&base).unwrap();
    let url = clone_origin(&base);
    let start = |path: &str, shallow| methods::ProjectsCloneStartParams {
        url: url.clone(),
        path: Some(base.join(path).to_string_lossy().into_owned()),
        name: None,
        space_id: None,
        shallow,
    };

    let started = o.clone_start(start("shallow-copy", true)).unwrap();
    assert_eq!((started.status, started.name.as_str()), (methods::ProjectCloneStatus::Cloning, "shallow-copy"));
    let done = settled_clone(o, &started.id).await;
    assert_eq!(done.status, methods::ProjectCloneStatus::Done, "{:?}", done.problem);
    let project = fixture.store.project_get(done.project_id.unwrap()).unwrap().unwrap();
    assert!(project.is_git && project.name == "shallow-copy");
    assert!(base.join("shallow-copy/.git/shallow").exists(), "shallow chosen up front");
    assert!(base.join("shallow-copy/README.md").exists());
    assert!(o.clone_start(start("shallow-copy", false)).unwrap_err().to_string().contains("already exists"));

    // A clone that cannot reach its address fails with a class and a retry, and dismiss forgets it.
    let missing = methods::ProjectsCloneStartParams { url: format!("{url}-missing"), ..start("missing", false) };
    let failed = settled_clone(o, &o.clone_start(missing).unwrap().id).await;
    let problem = failed.problem.clone().unwrap();
    assert_eq!(problem.action.unwrap().id, "retry");
    assert!(!base.join("missing").exists(), "a failed clone leaves no folder");
    assert!(o.clone_retry(&failed.id, true).is_ok(), "retry is offered, shallow this time");
    let failed_again = settled_clone(o, &failed.id).await;
    assert!(failed_again.shallow && failed_again.status == methods::ProjectCloneStatus::Failed);
    o.clone_dismiss(&failed.id).unwrap();
    assert!(o.clone_list().iter().all(|clone| clone.id != failed.id));

    // Unsafe addresses never reach git.
    for url in ["ext::sh -c touch", "--upload-pack=x"] {
        assert!(o.clone_start(methods::ProjectsCloneStartParams { url: url.into(), ..start("never", false) }).is_err());
    }
    // Without a folder the name comes from the address, beside the other projects.
    assert_eq!(super::project_clone::repo_name(&url).as_deref(), Some("origin-repo"));
    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn an_unknown_space_is_refused_before_git_and_one_folder_has_one_clone() {
    let fixture = Fixture::new();
    let o = &fixture.orchestrator;
    let base = std::env::temp_dir().join(format!("koko-project-clone-{}", Uuid::now_v7()));
    std::fs::create_dir_all(&base).unwrap();
    let url = clone_origin(&base);
    let start = |path: &str| methods::ProjectsCloneStartParams {
        url: url.clone(),
        path: Some(base.join(path).to_string_lossy().into_owned()),
        name: None,
        space_id: None,
        shallow: false,
    };

    // An unknown space is refused before git runs: no folder, nothing listed.
    let unknown = methods::ProjectsCloneStartParams { space_id: Some(Uuid::now_v7()), ..start("no-space") };
    assert!(o.clone_start(unknown).unwrap_err().to_string().contains("space"));
    assert!(!base.join("no-space").exists());
    assert!(o.clone_list().is_empty());

    // A failed clone keeps its listing while its folder is gone, so the same folder spelled
    // another way is still the same clone, not a second one into the same place.
    let missing = methods::ProjectsCloneStartParams { url: format!("{url}-missing"), ..start("dup-copy") };
    let failed = settled_clone(o, &o.clone_start(missing).unwrap().id).await;
    assert_eq!(failed.status, methods::ProjectCloneStatus::Failed);
    assert!(!base.join("dup-copy").exists(), "a failed clone leaves no folder");
    let trailing = methods::ProjectsCloneStartParams {
        path: Some(format!("{}/", base.join("dup-copy").display())),
        ..start("dup-copy")
    };
    assert!(o.clone_start(trailing).unwrap_err().to_string().contains("already listed"));
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&base, base.join("link")).unwrap();
        let linked = methods::ProjectsCloneStartParams {
            path: Some(base.join("link/dup-copy").to_string_lossy().into_owned()),
            ..start("dup-copy")
        };
        assert!(o.clone_start(linked).unwrap_err().to_string().contains("already listed"));
    }
    // The listed clone itself can still be tried again, and its claimed folder is removed
    // when that fails too.
    assert!(o.clone_retry(&failed.id, false).is_ok());
    assert_eq!(settled_clone(o, &failed.id).await.status, methods::ProjectCloneStatus::Failed);
    assert!(!base.join("dup-copy").exists());
    o.clone_dismiss(&failed.id).unwrap();

    // A space deleted while the clone runs fails only the add step. The folder is kept and
    // retrying tries the add again instead of refusing the folder that now exists.
    let space = o.create_space("Clone space".into(), None, None).await.unwrap();
    let into_space = methods::ProjectsCloneStartParams { space_id: Some(space.id), ..start("add-copy") };
    let started = o.clone_start(into_space).unwrap();
    o.delete_space(space.id).unwrap();
    let failed = settled_clone(o, &started.id).await;
    assert_eq!(failed.status, methods::ProjectCloneStatus::Failed, "{:?}", failed.problem);
    assert!(base.join("add-copy/README.md").exists(), "the finished clone is kept");
    assert!(failed.problem.unwrap().detail.unwrap().contains("adding it as a project failed"));
    let retried = o.clone_retry(&failed.id, false).unwrap();
    assert_eq!(retried.status, methods::ProjectCloneStatus::Failed, "the space is still gone");
    assert!(base.join("add-copy/README.md").exists());
    fixture.store.space_insert(&space).unwrap();
    let retried = o.clone_retry(&failed.id, false).unwrap();
    assert_eq!(retried.status, methods::ProjectCloneStatus::Done, "{:?}", retried.problem);
    let project = fixture.store.project_get(retried.project_id.unwrap()).unwrap().unwrap();
    assert_eq!(project.space_id, Some(space.id));
    let _ = std::fs::remove_dir_all(&base);
}
