// Which MCP elicitation form fields hold a secret. A secret field is entered
// masked and its value is redacted from stored copies (the daemon mirrors this
// logic in `koko-protocol` for redaction; keep the two in step).
//
// Detection is conservative: a string field counts as a secret when its schema
// declares `format: "password"` (or `writeOnly`), or its key, title, or
// description clearly names a password, secret, token, API key, or credential.
// Ordinary fields — name, email, URL, date, username — stay plain.

type RecordLike = Record<string, unknown>;

const record = (value: unknown): RecordLike =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as RecordLike) : {};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Words of a name: camelCase, snake_case, kebab-case, and spaces all split. */
export function secretNameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const SECRET_WORDS = new Set(["password", "passwords", "passwd", "passphrase", "secret", "secrets", "token", "tokens", "credential", "credentials"]);
const KEY_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["api", "key"],
  ["private", "key"],
  ["access", "key"],
];
const JOINED = new Set(["apikey", "privatekey", "accesskey"]);

/** Key/title signal: a secret word, or an `api key` / `private key` / `access key` pair (joined forms count). */
function nameSignalsSecret(name: string): boolean {
  const words = secretNameWords(name);
  if (words.some((word) => SECRET_WORDS.has(word) || JOINED.has(word))) return true;
  return KEY_PAIRS.some(([a, b]) => words.some((word, i) => word === a && words[i + 1] === b));
}

/** Description signal: clear secret phrases. A bare "token" needs a qualifier, so "token count" stays plain. */
function descriptionSignalsSecret(description: string): boolean {
  const words = secretNameWords(description);
  const has = (word: string) => words.includes(word);
  const pair = (a: string, b: string) => words.some((word, i) => word === a && words[i + 1] === b);
  if (has("password") || has("passwords") || has("passwd") || has("passphrase") || has("credential") || has("credentials")) return true;
  if (has("apikey") || has("privatekey") || has("accesskey")) return true;
  if (KEY_PAIRS.some(([a, b]) => pair(a, b))) return true;
  if (has("secret") || has("secrets")) return true;
  return ["auth", "access", "bearer", "session", "refresh", "api", "personal"].some((qualifier) => pair(qualifier, "token") || pair(qualifier, "tokens"));
}

/**
 * Whether an elicitation field holds a secret. Only string fields can be
 * secrets; a field with fixed choices (`enum`/`oneOf`) shows its options, so
 * it stays plain unless the schema explicitly asks for a password.
 */
export function isSecretElicitationField(key: string, spec: unknown): boolean {
  const field = record(spec);
  const type = text(field.type);
  if (type && type !== "string") return false;
  if (text(field.format).toLowerCase() === "password") return true;
  if (field.writeOnly === true) return true;
  if (Array.isArray(field.enum) || Array.isArray(field.oneOf)) return false;
  if (nameSignalsSecret(key)) return true;
  if (nameSignalsSecret(text(field.title))) return true;
  return descriptionSignalsSecret(text(field.description));
}

/** The secret field keys of an elicitation `requestedSchema`, in schema order. */
export function secretElicitationFields(schema: unknown): string[] {
  return Object.entries(record(record(schema).properties))
    .filter(([key, spec]) => isSecretElicitationField(key, spec))
    .map(([key]) => key);
}
