// The composer's account menu rows: real identity where the accounts list knows
// it, signed-out accounts named and unchoosable, and one row per identity even
// when two instances hold it. Pure, so the rules are testable.
import { accountLabel } from "./accountLabel.ts";
import type { AccountSummary } from "./protocol";

export interface AccountMenuRow {
  instance: string;
  title: string;
  subtitle?: string;
  disabled: boolean;
}

// A blank field from the daemon is no field: it must not title a row, pad a
// subtitle, or stand in for the identity that deduplicates two instances.
const present = (value: string | null | undefined): string | undefined => value?.trim() || undefined;

const identityKey = (account: AccountSummary): string | null => {
  const key = present(account.key);
  if (key) return key.toLowerCase();
  const email = present(account.identity?.email);
  return email ? `${account.provider.kind}:${email.toLowerCase()}` : null;
};

export function accountMenuRows(
  instances: readonly string[],
  accounts: readonly AccountSummary[],
  kind: string,
  currentInstance: string,
  ran = false,
): AccountMenuRow[] {
  const byInstance = new Map(
    accounts.filter((a) => a.provider.kind === kind).map((a) => [a.provider.instance, a]),
  );
  const rows: AccountMenuRow[] = [];
  const seen = new Map<string, number>();
  for (const instance of instances) {
    const account = byInstance.get(instance);
    const key = account ? identityKey(account) : null;
    if (key && seen.has(key)) {
      // Same identity under two instances: one row, keeping the thread's
      // instance when it is one of them.
      const at = seen.get(key)!;
      const candidate = rowFor(instance, account, ran);
      // A signed-in copy beats a signed-out one, so the identity stays
      // choosable; between copies alike in that, the thread's instance wins.
      const replace =
        candidate.disabled !== rows[at].disabled
          ? !candidate.disabled
          : instance === currentInstance && rows[at].instance !== currentInstance;
      if (replace) rows[at] = candidate;
      continue;
    }
    if (key) seen.set(key, rows.length);
    rows.push(rowFor(instance, account, ran));
  }
  return rows;
}

function rowFor(instance: string, account: AccountSummary | undefined, ran: boolean): AccountMenuRow {
  if (!account) return { instance, title: accountLabel(instance, ran), disabled: false };
  const signedOut = account.status === "signed_out" || account.status === "needs_sign_in";
  const email = present(account.identity?.email);
  const name = present(account.name);
  const title = email ?? name ?? accountLabel(instance, ran);
  const detail = [
    email && name && name !== email ? name : null,
    present(account.identity?.plan) ?? null,
    signedOut ? "Signed out. Sign in on your computer to use this account." : null,
  ].filter(Boolean);
  return {
    instance,
    title,
    subtitle: detail.length ? detail.join(" · ") : undefined,
    disabled: signedOut,
  };
}
