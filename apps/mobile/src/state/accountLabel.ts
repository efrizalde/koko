/**
 * "Default", "Work": an account instance as a row value. The instance `default` is the computer's own login. For a new chat
 * choosing it follows the defaults; a thread that already ran keeps that login whatever the default is now, so it is
 * named for what it is.
 */
export const accountLabel = (instance: string, ran = false): string => {
  const name = instance.trim();
  if (!name) return "Account";
  if (name === "default") return ran ? "CLI account" : "Default";
  return name.charAt(0).toUpperCase() + name.slice(1);
};
