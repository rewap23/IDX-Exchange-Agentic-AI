import "../../lib/env.ts"; // must stay first: loads .env before other modules read it
import { orchestrate } from "./orchestrator.ts";
import { classifyIntent } from "./intent.ts";
import { closePool } from "../property-search/db.ts";

const [command, ...args] = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main(): Promise<void> {
  if (command === "ask") {
    const userId = flag("user") ?? process.env.OPENCLAW_SESSION_ID;
    if (!userId) throw new Error("Pass the current OpenClaw session key with --user.");
    const message = await readStdin();
    if (!message) throw new Error("Provide the user's message on standard input.");
    const result = await orchestrate(message, userId);
    if (args.includes("--json")) {
      console.log(JSON.stringify({
        intent: result.classification.intent,
        agents: result.classification.agents,
        classifier: result.classification.source,
        errors: result.errors,
        response: result.response,
      }, null, 2));
    } else {
      console.log(result.response);
    }
    return;
  }

  if (command === "classify") {
    // Offline routing check: no database or API calls.
    console.log(JSON.stringify(classifyIntent(await readStdin())));
    return;
  }

  console.error("usage: node cli.ts ask --user SESSION_KEY [--json] | classify  (message on stdin)");
  process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`IDX assistant failed: ${message}`);
    process.exitCode = 1;
  })
  .finally(() => closePool());
