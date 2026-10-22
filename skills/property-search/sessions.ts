import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ListingRow } from "./listings.ts";
import type { PropertyFilters } from "./parser.ts";

export interface UserSession extends PropertyFilters {
  lastResults?: ListingRow[];
  conversationStep: number;
  budgetSkipped: boolean;
  preferenceSkipped: boolean;
  page: number;
}

const sessions = new Map<string, UserSession>();

function sessionPath(userId: string): string {
  if (!userId.trim()) throw new Error("A non-empty session/user ID is required.");
  const directory = process.env.IDX_SESSION_DIR
    ?? join(homedir(), ".openclaw", "idx-intern", "sessions");
  const key = createHash("sha256").update(userId).digest("hex");
  return join(directory, `${key}.json`);
}

function freshSession(): UserSession {
  return {
    city: null,
    maxPrice: null,
    beds: null,
    baths: null,
    sqft: null,
    type: null,
    pool: null,
    hasView: null,
    maxHoa: null,
    conversationStep: 0,
    budgetSkipped: false,
    preferenceSkipped: false,
    page: 1,
  };
}

function isUserSession(value: unknown): value is UserSession {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const session = value as Record<string, unknown>;
  if (!Number.isInteger(session.conversationStep) || !Number.isInteger(session.page)
    || typeof session.budgetSkipped !== "boolean"
    || typeof session.preferenceSkipped !== "boolean") return false;
  if (session.city !== null && typeof session.city !== "string") return false;
  if (session.maxPrice !== null && typeof session.maxPrice !== "number") return false;
  if (session.beds !== null && typeof session.beds !== "number") return false;
  if (session.baths !== null && typeof session.baths !== "number") return false;
  if (session.sqft !== null && typeof session.sqft !== "number") return false;
  if (session.type !== null && typeof session.type !== "string") return false;
  if (session.pool !== null && session.pool !== "True" && session.pool !== "False") return false;
  if (session.hasView !== null && session.hasView !== "True") return false;
  if (session.maxHoa !== null && typeof session.maxHoa !== "number") return false;
  if (session.lastResults !== undefined && !Array.isArray(session.lastResults)) return false;
  return true;
}

export function getSession(userId: string): UserSession {
  sessionPath(userId);
  let session = sessions.get(userId);
  if (!session) {
    session = freshSession();
    sessions.set(userId, session);
  }
  return session;
}

export function updateSession(userId: string, updates: Partial<UserSession>): UserSession {
  const session = { ...getSession(userId), ...updates };
  sessions.set(userId, session);
  return session;
}

export function clearSession(userId: string): void {
  sessions.delete(userId);
}

export async function loadSession(userId: string): Promise<UserSession> {
  const path = sessionPath(userId);
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      clearSession(userId);
      return getSession(userId);
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error(`Saved property-search session is invalid: ${path}`);
  }
  if (!isUserSession(parsed)) {
    throw new Error(`Saved property-search session has an invalid shape: ${path}`);
  }
  sessions.set(userId, parsed);
  return parsed;
}

export async function saveSession(userId: string): Promise<void> {
  const path = sessionPath(userId);
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, JSON.stringify(getSession(userId)), { mode: 0o600 });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export async function clearStoredSession(userId: string): Promise<void> {
  clearSession(userId);
  await rm(sessionPath(userId), { force: true });
}
