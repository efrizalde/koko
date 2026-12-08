//! `koko acp …`: ACP agents on the connected machine (the registry, installs, local commands, keys).

use std::io::Read;

use anyhow::{Result, bail};
use clap::Subcommand;
use koko_client::Client;
use koko_protocol::methods::*;

#[derive(Subcommand)]
pub enum AcpCmd {
    /// The ACP registry agents that run on this machine.
    Registry {
        /// Fetch the registry again instead of using the copy from the last day.
        #[arg(long)]
        refresh: bool,
    },
    /// Fetch registry agents' logos (monochrome SVG) and print each one's size, or the SVG with `--json`.
    Icons { ids: Vec<String> },
    /// The ACP agents added on this machine, and what each negotiated (`initialize` only, never a session).
    List,
    /// Install a registry agent at its exact version, or run your own copy of it with `--program`.
    Install {
        id: String,
        #[arg(long)]
        program: Option<String>,
        #[arg(long)]
        name: Option<String>,
    },
    /// Add a local ACP command. Each argument after `--` is passed as it is, without a shell.
    AddLocal {
        name: String,
        program: String,
        #[arg(last = true)]
        args: Vec<String>,
    },
    /// Install the registry's newest version of an agent.
    Upgrade { instance: String },
    /// Keep a key for an agent in the secret store. The value is read from standard input.
    SetKey { instance: String, variable: String },
    /// Remove an agent, its keys and the files Koko installed for it.
    Remove { instance: String },
}

pub async fn acp(client: &Client, cmd: AcpCmd, json: bool) -> Result<()> {
    let print = |value: &dyn erased::Json| -> Result<()> {
        println!("{}", value.pretty()?);
        Ok(())
    };
    match cmd {
        AcpCmd::Registry { refresh } => {
            let list = client.call::<AcpRegistryListMethod>(AcpRegistryListParams { force_refresh: refresh }).await?;
            if json {
                return print(&list);
            }
            if let Some(problem) = &list.problem {
                eprintln!("{}", problem.title.as_deref().unwrap_or("Couldn't reach the ACP registry"));
            }
            for agent in &list.agents {
                let how = match (agent.install, &agent.unavailable_reason) {
                    (Some(kind), _) => format!("{kind:?}").to_lowercase(),
                    (None, Some(reason)) => reason.clone(),
                    (None, None) => "unavailable".into(),
                };
                let lookalike = agent.looks_like.as_ref().map(|name| format!("  (looks like {name})")).unwrap_or_default();
                println!("{:<24} {:<10} {}{lookalike}", agent.id, agent.version, how);
            }
        }
        AcpCmd::Icons { ids } => {
            let found = client.call::<AcpRegistryIconsMethod>(AcpRegistryIconsParams { ids: ids.clone() }).await?;
            if json {
                return print(&found);
            }
            for id in &ids {
                match found.icons.get(id) {
                    Some(svg) => println!("{id:<24} {} bytes", svg.len()),
                    None => println!("{id:<24} no icon"),
                }
            }
        }
        AcpCmd::List => {
            let list = client.call::<AcpAgentsListMethod>(AcpAgentsListParams { probe: true }).await?;
            if json {
                return print(&list);
            }
            for agent in &list.agents {
                let state = agent.problem.as_ref().and_then(|p| p.title.clone()).unwrap_or_else(|| "ready".into());
                println!("{}  {}  {}  {}", agent.instance, agent.name, agent.agent.program, state);
            }
        }
        AcpCmd::Install { id, program, name } => {
            print(&client.call::<AcpAgentsInstall>(AcpAgentsInstallParams { registry_id: id, program, name }).await?)?;
        }
        AcpCmd::AddLocal { name, program, args } => {
            print(&client.call::<AcpAgentsAddLocal>(AcpAgentsAddLocalParams { name, program, args, env: Default::default() }).await?)?;
        }
        AcpCmd::Upgrade { instance } => {
            let params = AcpAgentsUpdateParams { instance, name: None, program: None, args: None, env: Default::default(), upgrade: true };
            print(&client.call::<AcpAgentsUpdate>(params).await?)?;
        }
        AcpCmd::SetKey { instance, variable } => {
            let mut value = String::new();
            std::io::stdin().read_to_string(&mut value)?;
            let value = value.trim_end_matches(['\n', '\r']).to_string();
            if value.is_empty() {
                bail!("Pipe the key on standard input, e.g. `printf %s \"$KEY\" | koko acp set-key <instance> <VARIABLE>`.");
            }
            let summary = client.call::<AcpAgentsSetSecret>(AcpAgentsSetSecretParams { instance, name: variable, value }).await?;
            println!("Saved for {}.", summary.name);
        }
        AcpCmd::Remove { instance } => {
            client.call::<AcpAgentsRemove>(AcpAgentsRemoveParams { instance }).await?;
            println!("Removed.");
        }
    }
    Ok(())
}

mod erased {
    pub trait Json {
        fn pretty(&self) -> serde_json::Result<String>;
    }
    impl<T: serde::Serialize> Json for T {
        fn pretty(&self) -> serde_json::Result<String> {
            serde_json::to_string_pretty(self)
        }
    }
}
