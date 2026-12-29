//! Capability scopes carried by a session token.
//!
//! OAuth-style scopes: every RPC method declares the
//! scope it needs, and the daemon rejects calls whose token lacks it. The
//! desktop bootstrap token carries every scope; paired clients default to the
//! least-privilege `ClientRole::Agent` role. Agent operations can still invoke
//! tools inside authorized threads; this role is not an OS sandbox.

use std::str::FromStr;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Role assigned to a paired client token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ClientRole {
    Viewer,
    /// Agent-operation access: orchestration and review, but no direct terminal,
    /// account, network administration, or access-management operations.
    #[default]
    Agent,
    /// Legacy elevated paired-client role. New pairings require explicit consent.
    Operator,
    /// Full paired-client role. New pairings require explicit consent.
    Admin,
}

impl ClientRole {
    pub const VIEWER_SCOPES: [Scope; 2] = [Scope::OrchestrationRead, Scope::NetworkRead];
    pub const AGENT_SCOPES: [Scope; 4] = [Scope::OrchestrationRead, Scope::OrchestrationOperate, Scope::ReviewWrite, Scope::NetworkRead];
    pub const OPERATOR_SCOPES: [Scope; 5] =
        [Scope::OrchestrationRead, Scope::OrchestrationOperate, Scope::TerminalOperate, Scope::ReviewWrite, Scope::NetworkRead];
    pub const ADMIN_SCOPES: [Scope; 7] = [
        Scope::OrchestrationRead,
        Scope::OrchestrationOperate,
        Scope::TerminalOperate,
        Scope::ReviewWrite,
        Scope::NetworkRead,
        Scope::AccountsWrite,
        Scope::NetworkAdmin,
    ];

    pub fn scopes(&self) -> &'static [Scope] {
        match self {
            ClientRole::Viewer => &Self::VIEWER_SCOPES,
            ClientRole::Agent => &Self::AGENT_SCOPES,
            ClientRole::Operator => &Self::OPERATOR_SCOPES,
            ClientRole::Admin => &Self::ADMIN_SCOPES,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            ClientRole::Viewer => "viewer",
            ClientRole::Agent => "agent",
            ClientRole::Operator => "operator",
            ClientRole::Admin => "admin",
        }
    }
}

impl std::fmt::Display for ClientRole {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ClientRole {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "viewer" => Ok(ClientRole::Viewer),
            "agent" => Ok(ClientRole::Agent),
            "operator" => Ok(ClientRole::Operator),
            "admin" => Ok(ClientRole::Admin),
            _ => Err(()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    /// Read threads, events, projects, provider status.
    OrchestrationRead,
    /// Send messages, interrupt, change modes, resolve approvals.
    OrchestrationOperate,
    /// Create and drive terminals.
    TerminalOperate,
    /// Read diff previews and submit review comments.
    ReviewWrite,
    /// Inspect pairing links and client sessions.
    AccessRead,
    /// Create or revoke pairing links and client sessions.
    AccessWrite,
    /// Sign this machine's provider accounts in and out, see their sign-in pages and codes, and
    /// remove them. Paired clients carry it, so a desktop signs accounts in on every machine.
    AccountsWrite,
    /// See the machine network: members, found machines, routes, doctor.
    NetworkRead,
    /// Change the machine network: add, remove, pause, rename, merge.
    NetworkAdmin,
    // Machine scopes. Only a daemon-to-daemon grant carries these, never a
    // device token, and `Scope::ALL` does not list them (see `Scope::MACHINE`).
    /// Op sync, presence and device token minting between members.
    MachinePeer,
    /// Relaying a client's connection through this machine to another member.
    MachineRelay,
    /// New threads, delegations, sends, git bundles and move leases.
    MachineDelegate,
    /// Forwarded agent tools.
    MachineTools,
    /// Forwarded terminal tools.
    MachineTerminals,
    /// File reads, writes and pushes from other machines.
    MachineFiles,
    /// Explicit clipboard send and paste.
    MachineClipboard,
    /// Universal clipboard (opt-in).
    MachineClipboardAuto,
    /// Port forwarding to this machine's loopback.
    MachinePorts,
    /// Settings fan-out.
    MachineSettings,
    /// Receiving pushed keys.
    MachineSecrets,
    /// Borrowing logins from this machine when it is the broker.
    MachineLogins,
}

impl Scope {
    /// Every client scope, which is what the bootstrap token carries. The machine
    /// scopes are not in it: they belong to daemon-to-daemon grants only.
    pub const ALL: [Scope; 9] = [
        Scope::OrchestrationRead,
        Scope::OrchestrationOperate,
        Scope::TerminalOperate,
        Scope::ReviewWrite,
        Scope::AccessRead,
        Scope::AccessWrite,
        Scope::AccountsWrite,
        Scope::NetworkRead,
        Scope::NetworkAdmin,
    ];

    /// Scopes granted to a default paired client (`ClientRole::Agent`).
    pub const CLIENT: [Scope; 4] = ClientRole::AGENT_SCOPES;

    /// Every machine scope a daemon-to-daemon grant can carry.
    pub const MACHINE: [Scope; 12] = [
        Scope::MachinePeer,
        Scope::MachineRelay,
        Scope::MachineDelegate,
        Scope::MachineTools,
        Scope::MachineTerminals,
        Scope::MachineFiles,
        Scope::MachineClipboard,
        Scope::MachineClipboardAuto,
        Scope::MachinePorts,
        Scope::MachineSettings,
        Scope::MachineSecrets,
        Scope::MachineLogins,
    ];

    /// What a target grants a member by default: everything except the opt-in
    /// capabilities (universal clipboard, pushed secrets, and credential lending).
    pub const MACHINE_DEFAULT: [Scope; 9] = [
        Scope::MachinePeer,
        Scope::MachineRelay,
        Scope::MachineDelegate,
        Scope::MachineTools,
        Scope::MachineTerminals,
        Scope::MachineFiles,
        Scope::MachineClipboard,
        Scope::MachinePorts,
        Scope::MachineSettings,
    ];

    pub fn is_machine(self) -> bool {
        Scope::MACHINE.contains(&self)
    }

    /// The capability name used by the `allow.<machine>.<capability>` registers
    /// (`delegate`, `files`, ...). `peer` is always granted and has none.
    pub fn capability(self) -> Option<&'static str> {
        match self {
            Scope::MachineRelay => Some("relay"),
            Scope::MachineDelegate => Some("delegate"),
            Scope::MachineTools => Some("tools"),
            Scope::MachineTerminals => Some("terminals"),
            Scope::MachineFiles => Some("files"),
            Scope::MachineClipboard => Some("clipboard"),
            Scope::MachineClipboardAuto => Some("clipboard_auto"),
            Scope::MachinePorts => Some("ports"),
            Scope::MachineSettings => Some("settings"),
            Scope::MachineSecrets => Some("secrets"),
            Scope::MachineLogins => Some("logins"),
            _ => None,
        }
    }

    pub fn from_capability(capability: &str) -> Option<Scope> {
        Scope::MACHINE.into_iter().find(|scope| scope.capability() == Some(capability))
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Scope::OrchestrationRead => "orchestration:read",
            Scope::OrchestrationOperate => "orchestration:operate",
            Scope::TerminalOperate => "terminal:operate",
            Scope::ReviewWrite => "review:write",
            Scope::AccessRead => "access:read",
            Scope::AccessWrite => "access:write",
            Scope::AccountsWrite => "accounts:write",
            Scope::NetworkRead => "network:read",
            Scope::NetworkAdmin => "network:admin",
            Scope::MachinePeer => "machine:peer",
            Scope::MachineRelay => "machine:relay",
            Scope::MachineDelegate => "machine:delegate",
            Scope::MachineTools => "machine:tools",
            Scope::MachineTerminals => "machine:terminals",
            Scope::MachineFiles => "machine:files",
            Scope::MachineClipboard => "machine:clipboard",
            Scope::MachineClipboardAuto => "machine:clipboard_auto",
            Scope::MachinePorts => "machine:ports",
            Scope::MachineSettings => "machine:settings",
            Scope::MachineSecrets => "machine:secrets",
            Scope::MachineLogins => "machine:logins",
        }
    }
}

impl std::fmt::Display for Scope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Header carrying the bearer token on the WebSocket upgrade request.
pub const AUTH_HEADER: &str = "authorization";
/// Query parameter accepted as a fallback for clients that cannot set headers.
pub const AUTH_QUERY_PARAM: &str = "token";

#[cfg(test)]
mod accounts_write_tests {
    use super::{ClientRole, Scope};

    #[test]
    fn roles_and_least_privilege_scopes() {
        assert_eq!(ClientRole::Viewer.scopes(), &[Scope::OrchestrationRead, Scope::NetworkRead]);
        assert_eq!(
            ClientRole::Agent.scopes(),
            &[Scope::OrchestrationRead, Scope::OrchestrationOperate, Scope::ReviewWrite, Scope::NetworkRead,]
        );
        assert!(!ClientRole::Agent.scopes().contains(&Scope::TerminalOperate));
        assert!(!ClientRole::Agent.scopes().contains(&Scope::AccountsWrite));
        assert!(!ClientRole::Agent.scopes().contains(&Scope::NetworkAdmin));
        assert_eq!(
            ClientRole::Operator.scopes(),
            &[Scope::OrchestrationRead, Scope::OrchestrationOperate, Scope::TerminalOperate, Scope::ReviewWrite, Scope::NetworkRead,]
        );
        assert!(!ClientRole::Operator.scopes().contains(&Scope::NetworkAdmin));
        assert!(!ClientRole::Operator.scopes().contains(&Scope::AccountsWrite));
        assert!(ClientRole::Admin.scopes().contains(&Scope::AccountsWrite));
        assert!(ClientRole::Admin.scopes().contains(&Scope::NetworkAdmin));
        assert!(!ClientRole::Admin.scopes().contains(&Scope::AccessWrite));
        assert!(!Scope::CLIENT.contains(&Scope::AccountsWrite));
        assert!(!Scope::CLIENT.contains(&Scope::NetworkAdmin));
        assert!(!Scope::CLIENT.contains(&Scope::AccessWrite));
        for method in [
            "providers.accounts.create",
            "providers.accounts.sign_in",
            "providers.accounts.login.start",
            "providers.accounts.login.input",
            "providers.accounts.login.cancel",
            "providers.accounts.login.finish",
            "providers.accounts.sign_out",
            "providers.accounts.remove",
            "login.broker.bind",
        ] {
            assert_eq!(crate::methods::scope_for(method), Some(Some(Scope::AccountsWrite)), "{method}");
        }
        for method in ["harness_updates.run", "harness_updates.cancel", "daemon_update.run", "network.remove", "login.broker.set"] {
            assert_eq!(crate::methods::scope_for(method), Some(Some(Scope::NetworkAdmin)), "{method}");
        }
        for method in [
            "access.pairing.create",
            "access.exposure.set",
            "access.tokens.revoke",
            "access.tokens.revoke_all",
            "access.tokens.restore",
            "access.tokens.delete",
            "access.step_up.confirm",
            "daemon.shutdown",
        ] {
            assert_eq!(crate::methods::scope_for(method), Some(Some(Scope::AccessWrite)), "{method}");
        }
        // Following an invitation is inspection: it can neither mint nor reveal a code.
        assert_eq!(crate::methods::scope_for("access.pairing.status"), Some(Some(Scope::AccessRead)));
        assert!(!ClientRole::Admin.scopes().contains(&Scope::AccessRead));
        // Deciding who joins is access administration: no paired role can approve, reject or cancel.
        for method in ["access.pairing.approve", "access.pairing.reject", "access.pairing.cancel"] {
            assert_eq!(crate::methods::scope_for(method), Some(Some(Scope::AccessWrite)), "{method}");
        }
        for role in [ClientRole::Viewer, ClientRole::Agent, ClientRole::Operator, ClientRole::Admin] {
            assert!(!role.scopes().contains(&Scope::AccessWrite), "{role}");
        }
    }
}
