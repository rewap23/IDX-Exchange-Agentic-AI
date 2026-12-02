// Load the repository .env when a CLI is launched without --env-file (e.g. by an OpenClaw
// agent that dropped the flag). Variables already present in the environment win.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const envPath = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);
