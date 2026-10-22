import { listingCard } from "./cards.ts";
import { searchActiveListings } from "./listings.ts";
import { parsePropertyQuery } from "./parser.ts";
import type { PropertyFilters } from "./parser.ts";
import {
  clearStoredSession,
  loadSession,
  saveSession,
  updateSession,
} from "./sessions.ts";
import type { UserSession } from "./sessions.ts";

const BUDGET_SKIP = /\b(?:no budget|any budget|no price limit|price is flexible|skip budget)\b/i;
const PREFERENCE_SKIP = /\b(?:any|no preference|surprise me|doesn't matter|does not matter)\b/i;
const NEXT_PAGE = /^\s*(?:more|next|show more|next page)\s*[.!]?\s*$/i;
const RESET = /^\s*(?:start over|reset search|clear preferences)\s*[.!]?\s*$/i;

type SearchFunction = typeof searchActiveListings;

export interface ConversationResponse {
  message: string;
  filters: PropertyFilters;
  results?: Awaited<ReturnType<SearchFunction>>;
}

function filtersFromSession(session: PropertyFilters): PropertyFilters {
  return {
    city: session.city,
    maxPrice: session.maxPrice,
    beds: session.beds,
    baths: session.baths,
    sqft: session.sqft,
    type: session.type,
    pool: session.pool,
    hasView: session.hasView,
    maxHoa: session.maxHoa,
  };
}

function filtersChanged(
  session: PropertyFilters,
  updates: Partial<PropertyFilters>,
): boolean {
  return (Object.keys(updates) as (keyof PropertyFilters)[])
    .some(key => updates[key] != null && updates[key] !== session[key]);
}

function applyFilters(
  userId: string,
  current: PropertyFilters,
  updates: Partial<PropertyFilters>,
): UserSession {
  return updateSession(userId, {
    city: updates.city ?? current.city,
    maxPrice: updates.maxPrice ?? current.maxPrice,
    beds: updates.beds ?? current.beds,
    baths: updates.baths ?? current.baths,
    sqft: updates.sqft ?? current.sqft,
    type: updates.type ?? current.type,
    pool: updates.pool ?? current.pool,
    hasView: updates.hasView ?? current.hasView,
    maxHoa: updates.maxHoa ?? current.maxHoa,
  });
}

function searchSummary(filters: PropertyFilters): string {
  return [
    filters.city,
    filters.type,
    filters.maxPrice != null ? `up to $${filters.maxPrice.toLocaleString("en-US")}` : null,
    filters.beds != null ? `${filters.beds}+ bd` : null,
    filters.baths != null ? `${filters.baths}+ ba` : null,
  ].filter(Boolean).join(" · ");
}

export async function handlePropertySearchMessage(
  userId: string,
  message: string,
  search: SearchFunction = searchActiveListings,
): Promise<ConversationResponse> {
  const input = message.trim();
  if (!input) throw new Error("A non-empty message is required.");

  if (RESET.test(input)) {
    await clearStoredSession(userId);
    return {
      message: "Search preferences cleared. Which city should I search?",
      filters: filtersFromSession(await loadSession(userId)),
    };
  }

  const session = await loadSession(userId);
  if (NEXT_PAGE.test(input)) {
    if (session.lastResults === undefined) {
      return {
        message: "There are no earlier results in this conversation. Tell me what kind of home you’re looking for.",
        filters: filtersFromSession(session),
      };
    }
    const nextPage = updateSession(userId, { page: session.page + 1 });
    return runSearch(userId, nextPage, search);
  }

  const parsed = parsePropertyQuery(input);
  const changed = filtersChanged(session, parsed);
  let current = applyFilters(userId, session, parsed);
  if (changed) {
    current = updateSession(userId, { page: 1 });
  }

  if (BUDGET_SKIP.test(input)) {
    current = updateSession(userId, { budgetSkipped: true });
  }
  if (current.conversationStep <= 1 && BUDGET_SKIP.test(input)) {
    current = updateSession(userId, { conversationStep: 2 });
  }
  if (current.conversationStep >= 3 && PREFERENCE_SKIP.test(input)) {
    current = updateSession(userId, { preferenceSkipped: true, conversationStep: 4 });
  }

  if (!current.city) {
    await saveSession(userId);
    return { message: "Which city should I search?", filters: filtersFromSession(current) };
  }

  if (current.conversationStep === 0) {
    if (current.maxPrice != null || current.budgetSkipped) {
      current = updateSession(userId, { conversationStep: 2 });
    } else {
      current = updateSession(userId, { conversationStep: 1 });
      await saveSession(userId);
      return {
        message: "What budget should I use? For example, “under $1.2M,” or say “no budget.”",
        filters: filtersFromSession(current),
      };
    }
  }

  if (current.conversationStep === 1) {
    if (current.maxPrice != null || current.budgetSkipped) {
      current = updateSession(userId, { conversationStep: 2 });
    } else {
      await saveSession(userId);
      return {
        message: "What budget should I use? For example, “under $1.2M,” or say “no budget.”",
        filters: filtersFromSession(current),
      };
    }
  }

  const hasHomePreference = current.type != null || current.beds != null
    || current.preferenceSkipped;
  if (current.conversationStep === 2 && !hasHomePreference) {
    current = updateSession(userId, { conversationStep: 3 });
    await saveSession(userId);
    return {
      message: "Any preferences? Tell me a property type (single-family, condo, or townhome) and/or minimum bedrooms, or say “no preference.”",
      filters: filtersFromSession(current),
    };
  }
  if (current.conversationStep === 2 && hasHomePreference) {
    current = updateSession(userId, { conversationStep: 4 });
  }
  if (current.conversationStep === 3 && hasHomePreference) {
    current = updateSession(userId, { conversationStep: 4 });
  }
  if (current.conversationStep === 3) {
    await saveSession(userId);
    return {
      message: "Any preferences? Tell me a property type and/or minimum bedrooms, or say “no preference.”",
      filters: filtersFromSession(current),
    };
  }

  return runSearch(userId, current, search);
}

async function runSearch(
  userId: string,
  session: Awaited<ReturnType<typeof loadSession>>,
  search: SearchFunction,
): Promise<ConversationResponse> {
  const filters = filtersFromSession(session);
  await saveSession(userId);
  const results = await search(filters, session.page, 5);
  updateSession(userId, { lastResults: results.rows });
  await saveSession(userId);

  const summary = searchSummary(filters);
  const first = results.rows.length ? (results.page - 1) * results.limit + 1 : 0;
  const last = first ? first + results.rows.length - 1 : 0;
  const message = results.total === 0
    ? `No active listings match${summary ? ` ${summary}` : " those preferences"}.`
    : results.rows.length === 0
      ? `No more results (${results.total} total).`
      : [
        `Active listings${summary ? `: ${summary}` : ""} — showing ${first}-${last} of ${results.total}`,
        results.rows.map(listingCard).join("\n\n"),
        last < results.total ? "Say “more” to see the next page." : null,
      ].filter(Boolean).join("\n\n");
  return { message, filters, results };
}
