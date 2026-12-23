//! Why git would not switch a local chat's checkout, in words the composer can show.

/// `Problem::subject` of a refused checkout switch.
pub(crate) const BRANCH_SWITCH_SUBJECT: &str = "branch_switch";

/// Displays as the sentence the person reads; git's own words are its source.
///
/// The sentence stays on one line and short: clients replace anything that looks like a raw
/// error with a generic "Try again".
#[derive(Debug, thiserror::Error)]
#[error("{sentence}")]
pub(crate) struct BranchSwitchFailed {
    sentence: String,
    #[source]
    git: Box<dyn std::error::Error + Send + Sync>,
}

impl BranchSwitchFailed {
    pub(crate) fn new(project: &str, branch: &str, error: anyhow::Error) -> Self {
        let git = format!("{error:#}");
        let couldnt = format!("Koko couldn't switch it to {branch}");
        let sentence = if git.contains("would be overwritten by") {
            format!("{project} has uncommitted changes, so {couldnt}. Choose New worktree, or commit or stash them first.")
        } else if git.contains("index.lock") {
            format!("Another git process is using {project}, so {couldnt}. Try again, or remove a leftover index.lock.")
        } else if git.contains("already used by worktree") || git.contains("already checked out at") {
            format!("{branch} is open in another worktree, so Koko couldn't switch {project} to it. Choose New worktree.")
        } else {
            format!("Koko couldn't switch {project} to {branch}. Choose New worktree, or check the branch and try again.")
        };
        Self { sentence, git: error.into() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::rpc::{ProblemKind, codes};

    #[test]
    fn each_git_refusal_reads_as_one_sentence_and_keeps_gits_words_in_the_detail() {
        let refusals = [
            ("error: Your local changes to the following files would be overwritten by checkout:\n\tlib/app.dart", "uncommitted changes"),
            ("fatal: Unable to create 'C:/dev/app/.git/index.lock': File exists.", "Another git process"),
            ("fatal: 'main' is already used by worktree at 'C:/dev/app-main'", "another worktree"),
            ("fatal: invalid reference: main", "check the branch"),
        ];
        for (git, words) in refusals {
            let error = anyhow::Error::new(BranchSwitchFailed::new("app", "main", anyhow::anyhow!("git switch main failed: {git}")));
            let rpc = crate::problem::rpc_error(codes::CONFLICT, &error);
            assert!(rpc.message.contains(words), "{}", rpc.message);
            assert!(!rpc.message.contains('\n') && !rpc.message.contains("failed:"), "{}", rpc.message);
            let problem = rpc.problem().unwrap();
            assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::Conflict, Some(BRANCH_SWITCH_SUBJECT)));
            assert!(problem.detail.unwrap().contains(git), "git's own words stay available");
        }
    }
}
