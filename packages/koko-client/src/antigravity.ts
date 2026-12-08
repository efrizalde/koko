// Antigravity (`agy`) copy and commands the clients share (ADE-111). Words are fixed by the spec so every surface says the same thing.

/** Under a locked permission picker. */
export const ANTIGRAVITY_FULL_ACCESS_NOTE = "Antigravity only runs in Full access";

/** The terminal command that signs Antigravity in. */
export const ANTIGRAVITY_LOGIN_COMMAND = "agy";

/** Installation requires the vendor's current instructions and independent verification. */
export function antigravityInstallCommand(_platform: string): null {
  return null;
}

/** The environment variable that signs Antigravity in with a Gemini API key. */
export const GEMINI_API_KEY_ENV = "GEMINI_API_KEY";

/** `daemon.info` feature: the daemon takes named Antigravity accounts (`AccountLoginStartParams.named`). */
export const ANTIGRAVITY_ACCOUNTS_FEATURE = "antigravity.accounts.v1";
