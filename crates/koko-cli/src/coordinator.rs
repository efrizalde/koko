//! Commands for a project's Coordinator and for reading other threads' history.

use anyhow::{Context, Result, anyhow};
use clap::Subcommand;
use koko_client::Client;
use koko_protocol::methods::*;
use koko_protocol::{PermissionMode, ProviderInstance};
use serde_json::json;
use uuid::Uuid;

#[derive(Debug, Subcommand)]
pub enum HistoryCmd {
    /// Find threads by title or message text without waking them.
    Search {
        #[arg(long)]
        project: Option<Uuid>,
        #[arg(long)]
        all_projects: bool,
        #[arg(long)]
        query: Option<String>,
        #[arg(long)]
        include_archived: bool,
        #[arg(long)]
        cursor: Option<String>,
        #[arg(long, default_value_t = 50)]
        limit: u32,
    },
    /// Read a thread's saved messages in bounded pages.
    Read {
        thread: Uuid,
        #[arg(long)]
        before_seq: Option<i64>,
        #[arg(long)]
        through_seq: Option<i64>,
        #[arg(long)]
        message_seq: Option<i64>,
        #[arg(long)]
        text_offset: Option<u64>,
        #[arg(long, default_value_t = 100)]
        limit: u32,
    },
}

#[derive(Debug, Subcommand)]
pub enum CoordinatorCmd {
    /// Show the project's Coordinator thread, or null when it has none.
    Get { project: Uuid },
    /// Open the project's Coordinator, creating it when the project has none.
    Open {
        project: Uuid,
        #[arg(long, default_value = "claude-code")]
        provider: String,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        #[arg(long, value_parser = crate::parse_mode)]
        mode: Option<PermissionMode>,
        /// Your opening words, the first answer in the Coordinator's setup interview.
        /// A new Coordinator in a project without a brief starts that interview;
        /// the words are never saved as the brief.
        #[arg(long, alias = "brief", conflicts_with = "message_file")]
        message: Option<String>,
        /// Read the opening message from a file (`-` reads standard input).
        #[arg(long, alias = "brief-file")]
        message_file: Option<String>,
    },
    /// Redo the setup interview on the project's Coordinator. It must be idle.
    Setup { project: Uuid },
    /// Refresh an idle Coordinator's context: it writes a handoff and a fresh session takes over.
    RefreshContext { thread: Uuid },
    /// Replace the handoff of the Coordinator's latest context refresh.
    EditHandoff {
        thread: Uuid,
        rotation_id: String,
        /// The new handoff (`-` reads standard input).
        #[arg(long)]
        file: String,
    },
    /// Move an idle Coordinator to another harness or model; its conversation stays.
    SwitchHarness {
        project: Uuid,
        #[arg(long)]
        provider: String,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        #[arg(long, value_parser = crate::parse_mode)]
        mode: Option<PermissionMode>,
    },
}

pub async fn history(client: &Client, cmd: HistoryCmd) -> Result<()> {
    let result = match cmd {
        HistoryCmd::Search { project, all_projects, query, include_archived, cursor, limit } => {
            let project = match project {
                Some(project) => Some(crate::verified_project_id(client, project).await?),
                None => None,
            };
            client
                .call_raw(
                    ThreadsSearch::NAME,
                    json!({"project_id":project,"all_projects":all_projects,"query":query,"include_archived":include_archived,"cursor":cursor,"limit":limit}),
                )
                .await?
        }
        HistoryCmd::Read { thread, before_seq, through_seq, message_seq, text_offset, limit } => {
            client
                .call_raw(
                    ThreadsRead::NAME,
                    json!({"thread_id":thread,"before_seq":before_seq,"through_seq":through_seq,"message_seq":message_seq,"text_offset":text_offset,"limit":limit}),
                )
                .await?
        }
    };
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}

fn provider(name: &str) -> Result<ProviderInstance> {
    Ok(ProviderInstance::default_for(name.parse().map_err(|error: String| anyhow!(error))?))
}

/// A file's text, or standard input for `-`.
fn read_text(path: &str, what: &str) -> Result<String> {
    if path == "-" {
        let mut text = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin().lock(), &mut text)
            .with_context(|| format!("read {what} from standard input"))?;
        return Ok(text);
    }
    std::fs::read_to_string(path).with_context(|| format!("read {path}"))
}

pub async fn coordinator(client: &Client, cmd: CoordinatorCmd) -> Result<()> {
    let result = match cmd {
        CoordinatorCmd::Get { project } => {
            let project = crate::verified_project_id(client, project).await?;
            serde_json::to_value(client.call::<CoordinatorGet>(CoordinatorGetParams { project_id: project }).await?)?
        }
        CoordinatorCmd::Open { project, provider: kind, model, effort, mode, message, message_file } => {
            let project = crate::verified_project_id(client, project).await?;
            let opening_message = match (message, message_file) {
                (Some(text), _) => Some(text),
                (None, Some(path)) => Some(read_text(&path, "the opening message")?),
                (None, None) => None,
            };
            let opened = client
                .call::<CoordinatorOpen>(CoordinatorOpenParams {
                    project_id: project,
                    provider: provider(&kind)?,
                    model,
                    effort,
                    permission_mode: mode,
                    opening_message,
                    initial_brief: None,
                    thread_id: None,
                    message_id: None,
                })
                .await?;
            serde_json::to_value(opened)?
        }
        CoordinatorCmd::Setup { project } => {
            let project = crate::verified_project_id(client, project).await?;
            serde_json::to_value(client.call::<CoordinatorSetup>(CoordinatorSetupParams { project_id: project }).await?)?
        }
        CoordinatorCmd::RefreshContext { thread } => {
            serde_json::to_value(client.call::<CoordinatorRefreshContext>(CoordinatorRefreshContextParams { thread_id: thread }).await?)?
        }
        CoordinatorCmd::EditHandoff { thread, rotation_id, file } => {
            let text = read_text(&file, "the handoff")?;
            serde_json::to_value(
                client.call::<CoordinatorEditHandoff>(CoordinatorEditHandoffParams { thread_id: thread, rotation_id, text }).await?,
            )?
        }
        CoordinatorCmd::SwitchHarness { project, provider: kind, model, effort, mode } => {
            let project = crate::verified_project_id(client, project).await?;
            serde_json::to_value(
                client
                    .call::<CoordinatorSwitchHarness>(CoordinatorSwitchHarnessParams {
                        project_id: project,
                        provider: provider(&kind)?,
                        model,
                        effort,
                        permission_mode: mode,
                    })
                    .await?,
            )?
        }
    };
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}
