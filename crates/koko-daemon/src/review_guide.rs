//! Guided pull request reviews (#426): the daemon-kept reading order for one
//! pull request. An agent writes the guide for a head, the daemon validates
//! and stores it, and every client reads the same guide and learns whether
//! it is stale for the head it is looking at. Mechanical steps are stored
//! after every other step, so no writer can bury the story under renames.
//!
//! This is the storage and contract slice. The Guide tab, the agent run
//! that writes a guide from a read-only checkout, and the agent tools that
//! call these methods land on top of it.

use std::sync::{Arc, Mutex};

use anyhow::{Result, ensure};
use koko_protocol::methods::{PrGuideGetParams, PrGuideResult, PrGuideSetParams, PrGuideStep, PrReviewGuide};
use koko_store::Store;

const MAX_STEPS: usize = 50;
const MAX_SUMMARY_CHARS: usize = 4_000;
const MAX_TITLE_CHARS: usize = 200;
const MAX_BODY_CHARS: usize = 4_000;
const MAX_PATH_CHARS: usize = 1_024;
const MAX_REPO_CHARS: usize = 256;

#[derive(Clone)]
pub struct ReviewGuides {
    store: Store,
    /// Serializes read-modify-write of one guide value.
    lock: Arc<Mutex<()>>,
}

impl ReviewGuides {
    pub fn new(store: Store) -> Self {
        Self { store, lock: Arc::new(Mutex::new(())) }
    }

    /// The stored guide for one pull request, marked stale when the caller
    /// names a current head the guide was not written for. A value that no
    /// longer parses reads as no guide rather than failing the read.
    pub fn get(&self, params: &PrGuideGetParams) -> Result<PrGuideResult> {
        ensure!(params.number > 0, "Choose a pull request number greater than zero.");
        let key = key(params.project_id, params.repo.as_deref(), params.number)?;
        let guide: Option<PrReviewGuide> = self.store.meta_get(&key)?.and_then(|text| serde_json::from_str(&text).ok());
        let stale = match (&guide, params.current_head_sha.as_deref()) {
            (Some(guide), Some(current)) if !current.trim().is_empty() => !guide.head_sha.eq_ignore_ascii_case(current.trim()),
            _ => false,
        };
        Ok(PrGuideResult { guide, stale })
    }

    /// Validate and store a guide, replacing any guide for the same pull
    /// request. The stored steps keep the written order, with mechanical
    /// steps moved after the rest.
    pub fn set(&self, params: &PrGuideSetParams) -> Result<PrGuideResult> {
        ensure!(params.number > 0, "Choose a pull request number greater than zero.");
        let key = key(params.project_id, params.repo.as_deref(), params.number)?;
        let guide = PrReviewGuide {
            head_sha: valid_head_sha(&params.head_sha)?,
            summary: bounded_text(&params.summary, MAX_SUMMARY_CHARS, "summary")?,
            steps: valid_steps(&params.steps)?,
            written_at: chrono::Utc::now(),
        };
        let _guard = self.lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        self.store.meta_set(&key, &serde_json::to_string(&guide)?)?;
        Ok(PrGuideResult { guide: Some(guide), stale: false })
    }
}

/// One meta value per pull request. The repo segment keeps group project
/// members apart; a single project stores under a dash.
fn key(project_id: koko_protocol::ProjectId, repo: Option<&str>, number: u64) -> Result<String> {
    let repo = match repo.map(str::trim).filter(|repo| !repo.is_empty()) {
        Some(repo) => {
            ensure!(repo.chars().count() <= MAX_REPO_CHARS, "The repository name is too long.");
            ensure!(!repo.contains(['\n', '\r', '\0']), "The repository name is not valid.");
            repo
        }
        None => "-",
    };
    Ok(format!("pr.review_guide.v1:{project_id}:{repo}:{number}"))
}

fn valid_head_sha(value: &str) -> Result<String> {
    let sha = value.trim().to_ascii_lowercase();
    ensure!((7..=64).contains(&sha.len()) && sha.bytes().all(|byte| byte.is_ascii_hexdigit()), "The head must be a commit sha.");
    Ok(sha)
}

fn bounded_text(value: &str, max_chars: usize, what: &str) -> Result<String> {
    let text = value.trim();
    ensure!(!text.is_empty(), "The guide {what} is empty.");
    ensure!(text.chars().count() <= max_chars, "The guide {what} is too long.");
    Ok(text.to_owned())
}

fn valid_steps(steps: &[PrGuideStep]) -> Result<Vec<PrGuideStep>> {
    ensure!(!steps.is_empty(), "A guide needs at least one step.");
    ensure!(steps.len() <= MAX_STEPS, "A guide holds at most {MAX_STEPS} steps.");
    let mut checked = Vec::with_capacity(steps.len());
    for step in steps {
        ensure!(!(step.look_closely && step.mechanical), "A mechanical step cannot also be marked look closely.");
        let path = match step.path.as_deref().map(str::trim).filter(|path| !path.is_empty()) {
            Some(path) => {
                ensure!(path.chars().count() <= MAX_PATH_CHARS, "A step path is too long.");
                ensure!(
                    !path.starts_with('/') && !path.split('/').any(|part| part == ".." || part.is_empty()),
                    "A step path must stay inside the repository."
                );
                Some(path.to_owned())
            }
            None => None,
        };
        ensure!(path.is_some() || (step.start_line.is_none() && step.end_line.is_none()), "A step line range needs a path.");
        if let Some(start) = step.start_line {
            ensure!(start > 0, "A step line range starts at line 1 or later.");
        }
        if let Some(end) = step.end_line {
            ensure!(end > 0, "A step line range ends at line 1 or later.");
            ensure!(step.start_line.is_some(), "A step line range needs a start line.");
        }
        if let (Some(start), Some(end)) = (step.start_line, step.end_line) {
            ensure!(end >= start, "A step line range ends before it starts.");
        }
        checked.push(PrGuideStep {
            title: bounded_text(&step.title, MAX_TITLE_CHARS, "step title")?,
            body: bounded_text(&step.body, MAX_BODY_CHARS, "step body")?,
            path,
            start_line: step.start_line,
            end_line: step.end_line,
            look_closely: step.look_closely,
            mechanical: step.mechanical,
        });
    }
    ensure!(checked.iter().any(|step| !step.mechanical), "A guide needs a step that is not mechanical.");
    // Reading order first, mechanical last. Both groups keep written order.
    let (story, mechanical): (Vec<_>, Vec<_>) = checked.into_iter().partition(|step| !step.mechanical);
    Ok(story.into_iter().chain(mechanical).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::ProjectId;

    fn step(title: &str, mechanical: bool) -> PrGuideStep {
        PrGuideStep {
            title: title.into(),
            body: format!("Read {title}."),
            path: Some(format!("src/{title}.rs")),
            start_line: Some(1),
            end_line: Some(9),
            look_closely: false,
            mechanical,
        }
    }

    fn set_params(project_id: ProjectId, steps: Vec<PrGuideStep>) -> PrGuideSetParams {
        PrGuideSetParams {
            project_id,
            number: 12,
            repo: None,
            head_sha: "ABCDEF1234567".into(),
            summary: "The story of the change.".into(),
            steps,
        }
    }

    fn get_params(project_id: ProjectId, current_head_sha: Option<&str>) -> PrGuideGetParams {
        PrGuideGetParams { project_id, number: 12, repo: None, current_head_sha: current_head_sha.map(str::to_owned) }
    }

    #[test]
    fn a_guide_round_trips_with_mechanical_steps_last_and_staleness_by_head() {
        let guides = ReviewGuides::new(Store::open_in_memory().unwrap());
        let project_id = ProjectId::now_v7();
        let stored = guides.set(&set_params(project_id, vec![step("rename", true), step("core", false), step("format", true)])).unwrap();
        let titles: Vec<&str> = stored.guide.as_ref().unwrap().steps.iter().map(|step| step.title.as_str()).collect();
        assert_eq!(titles, ["core", "rename", "format"], "mechanical steps group at the end, written order kept");
        assert_eq!(stored.guide.as_ref().unwrap().head_sha, "abcdef1234567", "the head is stored lower case");
        assert!(!stored.stale);

        let fresh = guides.get(&get_params(project_id, Some("ABCDEF1234567"))).unwrap();
        assert!(fresh.guide.is_some() && !fresh.stale, "the same head, any case, is not stale");
        let stale = guides.get(&get_params(project_id, Some("1234567abcdef"))).unwrap();
        assert!(stale.guide.is_some() && stale.stale, "a moved head marks the guide stale, guide still readable");
        let unknown = guides.get(&get_params(project_id, None)).unwrap();
        assert!(!unknown.stale, "no current head named, no staleness claim");
    }

    #[test]
    fn guides_are_kept_apart_by_project_repo_and_number() {
        let guides = ReviewGuides::new(Store::open_in_memory().unwrap());
        let project_id = ProjectId::now_v7();
        guides.set(&set_params(project_id, vec![step("core", false)])).unwrap();
        assert!(guides.get(&get_params(ProjectId::now_v7(), None)).unwrap().guide.is_none(), "another project");
        let mut other_number = get_params(project_id, None);
        other_number.number = 13;
        assert!(guides.get(&other_number).unwrap().guide.is_none(), "another pull request");
        let mut member = get_params(project_id, None);
        member.repo = Some("member".into());
        assert!(guides.get(&member).unwrap().guide.is_none(), "a group member is its own guide");
    }

    #[test]
    fn invalid_guides_are_refused_and_nothing_is_stored() {
        let guides = ReviewGuides::new(Store::open_in_memory().unwrap());
        let project_id = ProjectId::now_v7();
        let mut bad = set_params(project_id, vec![]);
        assert!(guides.set(&bad).is_err(), "no steps");
        bad = set_params(project_id, vec![step("rename", true)]);
        assert!(guides.set(&bad).is_err(), "mechanical only");
        bad = set_params(project_id, vec![step("core", false)]);
        bad.head_sha = "not-a-sha".into();
        assert!(guides.set(&bad).is_err(), "head is not a sha");
        bad = set_params(project_id, vec![step("core", false)]);
        bad.steps[0].path = Some("../outside.rs".into());
        assert!(guides.set(&bad).is_err(), "path leaves the repository");
        bad = set_params(project_id, vec![step("core", false)]);
        bad.steps[0].end_line = Some(0);
        assert!(guides.set(&bad).is_err(), "range ends before it starts");
        bad = set_params(project_id, vec![step("core", false)]);
        bad.steps[0].start_line = None;
        bad.steps[0].end_line = Some(0);
        assert!(guides.set(&bad).is_err(), "range ends at line zero without a start");
        bad = set_params(project_id, vec![step("core", false)]);
        bad.steps[0].start_line = None;
        assert!(guides.set(&bad).is_err(), "range end without a start");
        bad = set_params(project_id, vec![step("core", false)]);
        bad.steps[0].look_closely = true;
        bad.steps[0].mechanical = true;
        assert!(guides.set(&bad).is_err(), "look closely and mechanical at once");
        assert!(guides.get(&get_params(project_id, None)).unwrap().guide.is_none(), "refusals store nothing");
    }

    #[test]
    fn a_corrupt_stored_value_reads_as_no_guide() {
        let store = Store::open_in_memory().unwrap();
        let project_id = ProjectId::now_v7();
        store.meta_set(&key(project_id, None, 12).unwrap(), "not json").unwrap();
        let guides = ReviewGuides::new(store);
        assert!(guides.get(&get_params(project_id, None)).unwrap().guide.is_none());
    }
}
