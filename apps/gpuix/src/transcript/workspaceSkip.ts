// The Skip beside "Seeding dependencies" while a workspace is prepared. A
// failed skip must say so: seeding carrying on is the only other sign, and
// it looks the same as a skip that was never pressed. The report carries a
// retry, and a retry that fails reports again the same way.
export function runWorkspaceSkip(
  skip: () => Promise<void>,
  report: (error: unknown, retry: () => void) => void,
): void {
  const attempt = () => {
    void skip().catch((error) => report(error, attempt))
  }
  attempt()
}
