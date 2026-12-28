import type { StaticMessageKey } from "@/lib/i18n";
import { PermissionError, type InstagramContext } from "@/lib/instagram/provider";
import { getAudienceBreakdown } from "@/lib/meta/client";

/** Shares in percent, biggest first, like { US: 41.2, MX: 22 }. */
type Shares = Record<string, number>;

export interface Crowd {
  /** How many people Instagram could put in a country. The shares are of these. */
  known: number;
  /** By two-letter country code. */
  countries: Shares;
  cities: Shares;
  ages: Shares;
}

export interface Audience {
  /** Everyone reached in the last 30 days. */
  reached: Crowd | null;
  /** Everyone who follows now. */
  followers: Crowd | null;
  /** Why there is none, in words the page translates. */
  why: { reached: StaticMessageKey | null; followers: StaticMessageKey | null };
}

/** Below this many followers Instagram says nothing about where people are. */
const ENOUGH = 100;

type Row = [name: string, people: number];
const sum = (rows: Row[]) => rows.reduce((all, [, people]) => all + people, 0);

function shares(rows: Row[], total: number, keep: number): Shares {
  return Object.fromEntries(
    [...rows]
      .sort((a, b) => b[1] - a[1])
      .slice(0, keep)
      .map(([name, people]): Row => [name, Math.round((people / total) * 1000) / 10])
      .filter(([, percent]) => percent > 0)
  );
}

/** Where an account's people are, asked of Instagram, or why it doesn't say. */
export async function getAudience(
  context: InstagramContext,
  followers: number | null
): Promise<Audience> {
  const none = (reason: StaticMessageKey): Audience => ({
    reached: null,
    followers: null,
    why: { reached: reason, followers: reason },
  });
  if (context.provider === "ZERNIO")
    return none("Zernio doesn't say where people are.");
  if (followers !== null && followers < ENOUGH)
    return none("Instagram only says this from 100 followers on.");

  const read = async (
    metric: Parameters<typeof getAudienceBreakdown>[2],
    empty: StaticMessageKey
  ): Promise<{ crowd: Crowd | null; why: StaticMessageKey | null }> => {
    try {
      const [countries, cities, ages] = await Promise.all(
        (["country", "city", "age"] as const).map((breakdown) =>
          getAudienceBreakdown(context, context.instagramId, metric, breakdown)
        )
      );
      const known = sum(countries);
      if (!known) return { crowd: null, why: empty };
      return {
        crowd: {
          known,
          countries: shares(countries, known, 45),
          // Only the biggest cities are named, so they are shares of everyone too.
          cities: shares(cities, known, 20),
          ages: shares(ages, sum(ages), 10),
        },
        why: null,
      };
    } catch (err) {
      console.warn(
        "[Instagram] audience unavailable:",
        err instanceof Error ? err.message : err
      );
      return {
        crowd: null,
        why:
          err instanceof PermissionError
            ? "Instagram doesn't share this with the permissions the account gave. Reconnect it to ask again."
            : "Instagram didn't answer. Try again in a minute.",
      };
    }
  };

  const [reached, following] = await Promise.all([
    read(
      "reached_audience_demographics",
      "Instagram has no count yet. It needs 100 people reached in 30 days, and is up to two days behind."
    ),
    read(
      "follower_demographics",
      "Instagram has no count yet of where the followers are."
    ),
  ]);
  return {
    reached: reached.crowd,
    followers: following.crowd,
    why: { reached: reached.why, followers: following.why },
  };
}
