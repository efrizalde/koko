// Account lists per machine for the model picker, kept apart from the Settings
// store (`accounts.ts`): account ids are per machine, so the picker reads the
// machine the chat runs on and never borrows another machine's names or
// signed-out states. Pure, so the rules are testable; the hook that fills this
// is `useMachineAccounts` in `accounts.ts`.
import type { AccountSummary } from "./protocol";

const NONE: AccountSummary[] = [];

export interface MachineAccountsCache {
  /** The machine's last answer this launch; empty until it answers, so rows keep plain labels. */
  list(machineId: string): AccountSummary[];
  /** Start a read; the token names it so a late answer cannot override a fresher one. */
  begin(machineId: string): number;
  /** Store an answer. False when a newer read already started and this one is stale. */
  answer(machineId: string, token: number, accounts: AccountSummary[]): boolean;
  /** A machine that cannot list accounts, or stopped answering, keeps what it last said (plain labels if nothing). */
  fail(machineId: string, token: number): boolean;
  forget(machineId: string): void;
  clear(): void;
}

export function createMachineAccountsCache(): MachineAccountsCache {
  const lists = new Map<string, AccountSummary[]>();
  const sequences = new Map<string, number>();
  const current = (machineId: string, token: number) => sequences.get(machineId) === token;
  return {
    list: (machineId) => lists.get(machineId) ?? NONE,
    begin(machineId) {
      const token = (sequences.get(machineId) ?? 0) + 1;
      sequences.set(machineId, token);
      return token;
    },
    answer(machineId, token, accounts) {
      if (!current(machineId, token)) return false;
      lists.set(machineId, accounts);
      return true;
    },
    fail: () => false,
    forget(machineId) {
      lists.delete(machineId);
      sequences.set(machineId, (sequences.get(machineId) ?? 0) + 1);
    },
    clear() {
      lists.clear();
      for (const machineId of sequences.keys()) {
        sequences.set(machineId, (sequences.get(machineId) ?? 0) + 1);
      }
    },
  };
}
