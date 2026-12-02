// Week 9: single entry point. Classify → route to one agent, or fan out to several in parallel → merge.
import { classifyWithFallback } from "./intent.ts";
import type { AgentName, Classification, SessionHint } from "./intent.ts";
import { DEFAULT_AGENTS, createContext } from "./agents.ts";
import type { AgentContext, AgentFn, AgentResult } from "./agents.ts";
import { loadSession } from "../property-search/sessions.ts";

export interface OrchestratorResult {
  classification: Classification;
  results: AgentResult[];
  errors: Array<{ agent: AgentName; message: string }>;
  response: string;
}

export interface OrchestratorDeps {
  agents?: Partial<Record<AgentName, AgentFn>>;
  classify?: (query: string, session: SessionHint) => Promise<Classification>;
  sessionHint?: (userId: string) => Promise<SessionHint>;
  context?: AgentContext;
}

const SECTION_TITLES: Record<AgentName, string> = {
  search: "🏠 Listings",
  market: "📊 Market",
  recommend: "✨ Similar homes",
  knowledge: "📚 Explained",
  email: "📝 Email draft",
};

export const HELP_MESSAGE = [
  "I can help with California real estate:",
  "• Find homes: “3 bed condos in Irvine under $900k”",
  "• Describe a vibe: “charming craftsman with mountain views”",
  "• Market stats: “Are prices rising in Pasadena?”",
  "• Similar homes: “show me similar to #1”",
  "• Terms & data: “What does DOM mean?”",
  "• Email drafts: “email me these listings” (never sent without approval)",
].join("\n");

async function defaultSessionHint(userId: string): Promise<SessionHint> {
  const session = await loadSession(userId);
  return { conversationStep: session.conversationStep, hasResults: Boolean(session.lastResults?.length) };
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Never leak connection strings or keys; DB/API errors are summarized.
  return message.replace(/(key|password|token)=\S+/gi, "$1=…").slice(0, 200);
}

export function formatCombinedResponse(
  results: AgentResult[],
  errors: OrchestratorResult["errors"],
): string {
  const multiple = results.length + errors.length > 1;
  const parts = results.map(result =>
    multiple ? `*${SECTION_TITLES[result.agent]}*\n${result.text}` : result.text);
  for (const error of errors) {
    parts.push(`*${SECTION_TITLES[error.agent]}*\nSorry, that part failed (${error.message}). The rest of the answer is still valid.`);
  }
  return parts.join("\n\n———\n\n");
}

export async function orchestrate(
  query: string,
  userId: string,
  deps: OrchestratorDeps = {},
): Promise<OrchestratorResult> {
  if (!userId.trim()) throw new Error("A stable OpenClaw session key is required.");
  const agents = { ...DEFAULT_AGENTS, ...deps.agents };
  const hint = await (deps.sessionHint ?? defaultSessionHint)(userId);
  const classification = await (deps.classify ?? classifyWithFallback)(query, hint);

  if (classification.intent === "unknown" || !classification.agents.length) {
    return { classification, results: [], errors: [], response: HELP_MESSAGE };
  }

  const context = deps.context ?? createContext();
  // Run every selected agent concurrently; one failure must not discard the others.
  const settled = await Promise.allSettled(
    classification.agents.map(agent => agents[agent](query, userId, context)),
  );
  const results: AgentResult[] = [];
  const errors: OrchestratorResult["errors"] = [];
  settled.forEach((outcome, i) => {
    if (outcome.status === "fulfilled") results.push(outcome.value);
    else errors.push({ agent: classification.agents[i]!, message: errorMessage(outcome.reason) });
  });

  const response = results.length
    ? formatCombinedResponse(results, errors)
    : `Sorry, I hit an issue (${errors.map(error => error.message).join("; ")}). Please try again.`;
  return { classification, results, errors, response };
}
