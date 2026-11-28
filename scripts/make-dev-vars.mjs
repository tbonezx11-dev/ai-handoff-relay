// Writes .dev.vars for local testing only: a loopback address, local test sign-in, and three random
// throwaway tokens for the command-line agents. The file is git-ignored and never leaves this Mac.
import { existsSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const path = new URL("../.dev.vars", import.meta.url);
if (existsSync(path)) {
  console.log(".dev.vars already exists; left as it is.");
} else {
  const token = () => randomBytes(32).toString("base64url");
  writeFileSync(
    path,
    [
      'PUBLIC_URL="http://localhost:8788"',
      'DEV_SIGNIN="1"',
      `TOKEN_CODE="${token()}"`,
      `TOKEN_CODEX="${token()}"`,
      `TOKEN_AGY="${token()}"`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  console.log("Wrote .dev.vars with local-only test values.");
}
