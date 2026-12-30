// The joining device's side of pairing (`POST /pair`), shared by the desktop and phone apps.
//
// A code used to be all a device needed. A host can now hold the device for approval: `/pair` then
// answers 202 with a secret claim, and the device asks `POST /pair/claim` until the host approves
// (200 with the token, exactly once), rejects (403) or the request lapses (401). The claim is kept
// in memory only and sent nowhere but the host that gave it.
import type { PairAwaitingApproval, PairResponse } from "./types.ts";

export type PairingFailure =
  /** The code was wrong, already used, cancelled or expired. */
  | "incorrect"
  /** Too many attempts; wait a minute. */
  | "rate_limited"
  /** The host refused the device's name. */
  | "reserved_name"
  /** The host rejected the device. */
  | "rejected"
  /** The host did not decide before the request lapsed. */
  | "lapsed"
  /** The host answered with another identity than the invitation names. */
  | "mismatch"
  /** The host's answer was missing what a device needs. */
  | "incomplete"
  /** The person stopped waiting, after the code was sent. */
  | "aborted"
  /** Stopped before the code was sent, so the code stays usable. */
  | "not_sent"
  /** Any other HTTP failure; `status` says which. */
  | "failed";

export class PairingError extends Error {
  readonly reason: PairingFailure;
  readonly status?: number;
  constructor(reason: PairingFailure, message: string, status?: number) {
    super(message);
    this.name = "PairingError";
    this.reason = reason;
    this.status = status;
  }
}

export interface PairWithCodeInput {
  /** The host's HTTP base, e.g. `https://host.example`. */
  base: string;
  code: string;
  deviceName: string;
  /** The identity the invitation carries; a host that answers with another is refused before any wait. */
  expectedEnvironmentId?: string;
  /** Called once when the host holds this device for approval. */
  onAwaitingApproval?: (expiresAt: string) => void;
  /** Stop waiting for approval. */
  signal?: AbortSignal;
  pollMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_POLL_MS = 2000;

/** Use a pairing code and, when the host asks for it, wait for approval. Resolves with the device token. */
export async function pairWithCode(input: PairWithCodeInput): Promise<PairResponse> {
  const doFetch = input.fetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = input.now ?? Date.now;
  const stopped = () => new PairingError("aborted", "Stopped waiting for approval.");
  const post = async (path: string, body: unknown, stop?: AbortSignal): Promise<Response> => {
    // One signal for the request timeout and, on a claim poll, stopping
    // the wait. Built by hand so older runtimes without AbortSignal.any
    // still stop at once.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const onStop = () => controller.abort();
    if (stop?.aborted) controller.abort();
    else stop?.addEventListener("abort", onStop, { once: true });
    try {
      return await doFetch(`${input.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: "error",
      });
    } finally {
      clearTimeout(timer);
      stop?.removeEventListener("abort", onStop);
    }
  };
  // The pause between polls ends as soon as the wait is stopped, not when
  // the pause would have run out.
  const pause = async (ms: number): Promise<void> => {
    const signal = input.signal;
    if (!signal) return sleep(ms);
    if (signal.aborted) throw stopped();
    let onStop!: () => void;
    try {
      await Promise.race([
        sleep(ms),
        new Promise<never>((_, reject) => {
          onStop = () => reject(stopped());
          signal.addEventListener("abort", onStop, { once: true });
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", onStop);
    }
  };
  const checkIdentity = (environmentId: unknown) => {
    if (typeof environmentId !== "string" || !environmentId)
      throw new PairingError("incomplete", "The pairing response was incomplete.");
    if (input.expectedEnvironmentId && input.expectedEnvironmentId !== environmentId)
      throw new PairingError("mismatch", "This invitation belongs to a different machine.");
  };
  const paired = async (response: Response): Promise<PairResponse> => {
    const result = (await response.json()) as PairResponse;
    if (!result?.token) throw new PairingError("incomplete", "The pairing response was incomplete.");
    checkIdentity(result.environment_id);
    return result;
  };

  // A wait stopped before it starts never sends the code, so the code
  // stays usable for a fresh attempt.
  if (input.signal?.aborted) throw new PairingError("not_sent", "Pairing stopped before the code was sent.");
  const response = await post("/pair", { code: input.code.trim(), device_name: input.deviceName });
  if (response.status === 200) return paired(response);
  if (response.status !== 202) throw failure(response.status);
  const waiting = (await response.json()) as PairAwaitingApproval;
  checkIdentity(waiting?.environment_id);
  const claim = waiting.claim;
  const expires = Date.parse(waiting.expires_at);
  // Without a readable expiry the wait has no deadline: dropped requests and
  // server errors would retry forever, so the answer counts as incomplete.
  if (!claim || !Number.isFinite(expires)) throw new PairingError("incomplete", "The pairing response was incomplete.");
  input.onAwaitingApproval?.(waiting.expires_at);
  // A little past the host's own deadline, so its final answer (401) is what ends the wait.
  let deadline = expires + 30000;
  for (;;) {
    if (input.signal?.aborted) throw stopped();
    if (now() > deadline) throw new PairingError("lapsed", "The other machine did not approve this device in time.");
    await pause(input.pollMs ?? DEFAULT_POLL_MS);
    if (input.signal?.aborted) throw stopped();
    let answer: Response;
    try {
      answer = await post("/pair/claim", { claim }, input.signal);
    } catch {
      if (input.signal?.aborted) throw stopped();
      continue; // A dropped request is retried until the deadline; the claim stays valid.
    }
    if (answer.status === 200) return paired(answer);
    if (answer.status === 202) {
      const still = (await answer.json().catch(() => null)) as PairAwaitingApproval | null;
      const lapses = still?.expires_at ? Date.parse(still.expires_at) : NaN;
      if (Number.isFinite(lapses)) deadline = lapses + 30000;
      continue;
    }
    if (answer.status === 403) throw new PairingError("rejected", "The other machine rejected this device.", 403);
    if (answer.status === 401) throw new PairingError("lapsed", "The other machine did not approve this device in time.", 401);
    if (answer.status >= 500) continue;
    throw failure(answer.status);
  }
}

function failure(status: number): PairingError {
  if (status === 401) return new PairingError("incorrect", "The pairing code is incorrect or expired.", status);
  if (status === 429) return new PairingError("rate_limited", "Too many pairing attempts. Wait a minute and try again.", status);
  if (status === 400) return new PairingError("reserved_name", "That device name is reserved. Choose another name.", status);
  return new PairingError("failed", `Pairing failed (${status}).`, status);
}
