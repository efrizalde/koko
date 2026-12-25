//! Stored account keys for the login broker: the binding and unmatched
//! records a borrower keeps per account, and the email match that tells
//! whether a lender still has that account. Moved verbatim from the parent
//! module; the stored key strings and behavior are unchanged.

use koko_protocol::ProviderKind;

pub(super) const BINDING_PREFIX: &str = "login_broker:bind:";
pub(super) const UNMATCHED_PREFIX: &str = "login_broker:unmatched:";

pub(super) fn binding_key(kind: ProviderKind, instance: &str) -> String {
    format!("{BINDING_PREFIX}{}:{instance}", kind.as_str())
}

/// A bound account the lender moved away from, whose account the new lender doesn't have: `{machine_id, email}`.
pub(super) fn unmatched_key(kind: ProviderKind, instance: &str) -> String {
    format!("{UNMATCHED_PREFIX}{}:{instance}", kind.as_str())
}

/// `(kind, instance)` of a binding or unmatched key.
pub(super) fn parse_account_key<'a>(prefix: &str, key: &'a str) -> Option<(ProviderKind, &'a str)> {
    let (kind, instance) = key.strip_prefix(prefix)?.split_once(':')?;
    Some((kind.parse().ok()?, instance))
}

pub(super) fn same_email(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}
