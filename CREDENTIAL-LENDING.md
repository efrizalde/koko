# Credential lending policy

This page records which agent sign-ins Koko may lend from one machine to another, under what limits, and what revocation does and does not do. It is the owner decision asked for in [#9](https://github.com/efrizalde/koko/issues/9) and [#896](https://github.com/efrizalde/koko/issues/896). The code that enforces it is `crates/koko-daemon/src/network/broker.rs` and `crates/koko-drivers/src/login_lend.rs`; the user-facing summary is in [the guide](GUIDE.md#lend-credentials-only-between-trusted-machines).

## Default: separate native logins

Sign in to each agent on each machine. That is the recommended setup and the only one Koko turns on by itself. Lending is a convenience for one person's own machines, not a way to share an account between people.

## Which sign-ins may be lent

| Agent | Lendable | Reason |
| :--- | :---: | :--- |
| Claude Code (subscription sign-in) | **Never** | Anthropic's terms distinguish Claude Code's own native sign-in from third-party products intermediating consumer credentials. Koko never reads the Claude Code OAuth token to send it elsewhere. Sign in on each machine, or push an Anthropic API key. |
| Claude Code (Anthropic API key) | Pushed key, not a loan | An API key is the supported way to authenticate the same account on several machines. It travels sealed to each machine (`push_secret`). |
| Codex | Opt-in | Lent only between the owner's own machines, under the limits below. OpenAI's terms forbid sharing account credentials with another person; a working token interface or a Koko opt-in is not provider approval. |
| omp | Opt-in | Same limits as Codex. |
| Any other agent | No | Not lendable until a decision like this one is recorded for it. |

A new agent becomes lendable only by amending this table with the provider's terms reviewed, never because its token happens to be readable.

### Claude Code decision (#896)

Decision: **keep the refusal.** Claude Code sign-ins stay on the machine that signed in. The engineering shape in #896 (single refresh, rotation push, identity check) is known, but the permission is not ours to grant: a subscription sign-in is for Claude Code on that machine. The user-facing refusal is `CLAUDE_NOT_LENT` in `broker.rs`, and `login_lend.rs` locates the Claude Code login only to recognise it, never to send it. Revisit only if Anthropic documents a supported way for a third-party app to carry a subscription sign-in to another machine.

## Limits on every loan

1. **Two opt-ins, both off by default.** The lending machine must allow the borrower's `logins` scope (`allow.<machine>.logins`), and the provider must set `providers.<kind>.allow_lending = true`. Choosing a broker never turns either on. Changing brokers, migrations and settings imports keep both values as they were.
2. **Eight hours at most.** Every loan is capped at `MAX_LOAN_TTL_SECS` (8 hours). Renewal re-checks the account, the peer, the generation and revocation; it never extends an expired loan.
3. **Fewest copies.** The token lives in the borrower's memory and in the agent process it starts, nowhere else. It is never stored on disk, logged, traced, returned by an RPC or shown in diagnostics. Loans record who borrowed what, never a credential.
4. **Borrowing never refreshes.** The borrower never redeems a refresh token. Only the lender's own agent refreshes, and new tokens are pushed to borrowers.

## What revocation does

Two different things are called revocation, and they must not be confused.

| | Koko lease revocation | Provider token revocation |
| :--- | :--- | :--- |
| How | `login.broker.revoke`, removing the peer, pausing it, or turning lending off | Signing out with the provider, or rotating the login on the lender |
| Effect | The lender records the loan as released, stops renewing it and tells the borrower to drop it. New borrows are refused. | The provider rejects the token everywhere it was copied. |
| Limit | A copy already in a borrower's memory or agent process keeps working at the provider until it expires, up to the 8-hour cap. Koko asks the borrower to release it but, today, does not wait for proof that it did: a borrower that is offline or does not answer keeps its copy. | Signs the lender out too, and every other borrower until they borrow again. |

So Koko revocation is not provider revocation. If a borrowing machine may be compromised, revoking the loan is not enough.

### Incident recovery

1. Revoke the loans: `login.broker.revoke` with `machine_id` (or `all: true`), and remove or pause the machine.
2. On the lending machine, sign out of the agent and sign back in. This invalidates every copied token at the provider.
3. Check the provider's own account page for sessions or devices you do not recognise, and end them there.
4. Turn `allow_lending` back on only once the borrowing machine is trusted again.

## Inventory

`login.broker.status` lists loans with their peer, provider, account and expiry, never the token. Settings shows the same list.

## Not yet enforced

These are part of the policy but not yet in code. They are tracked on #9:

- Revocation is persisted and confirmed by the peer. Restart reconciles undecided revocations before other work, and a peer that cannot confirm reports the revocation as unconfirmed rather than done.
- Delivery checks are separate from pre-write checks, so an action already committed still delivers its receipt if a hold begins afterwards.
