/**
 * Audience — Unit Tests
 *
 * Covers the shares built from Instagram's demographic insights, and the
 * reason given when it doesn't say.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { getAudience } from "../lib/reports/audience";

const context = {
  provider: "META",
  accessToken: "token",
  instagramId: "ig",
  unifiedLogin: false,
} as const;

/** An Instagram that knows these groups, by metric and breakdown. */
function instagram(known: Record<string, Record<string, number>>) {
  const fetchMock = vi.fn(async (input: string) => {
    const query = new URL(input).searchParams;
    const breakdown = query.get("breakdown") ?? "";
    const groups = known[`${query.get("metric")} ${breakdown}`];
    const results = Object.entries(groups ?? {}).map(([name, value]) => ({
      dimension_values: [name],
      value,
    }));
    return Response.json({
      data: groups
        ? [{ total_value: { breakdowns: [{ dimension_keys: [breakdown], results }] } }]
        : [],
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("getAudience", () => {
  it("turns counts into shares of everyone with a known country", async () => {
    const fetchMock = instagram({
      "reached_audience_demographics country": { MX: 250, US: 750 },
      "reached_audience_demographics city": { "Houston, Texas": 100 },
      "reached_audience_demographics age": { "25-34": 30, "35-44": 90 },
      "follower_demographics country": { US: 80, MX: 120 },
    });
    expect(await getAudience(context, 240)).toEqual({
      reached: {
        known: 1000,
        countries: { US: 75, MX: 25 },
        cities: { "Houston, Texas": 10 },
        ages: { "35-44": 75, "25-34": 25 },
      },
      followers: { known: 200, countries: { MX: 60, US: 40 }, cities: {}, ages: {} },
      why: { reached: null, followers: null },
    });
    const asked = fetchMock.mock.calls.map(([url]) => new URL(url).searchParams);
    for (const query of asked)
      expect(query.get("timeframe")).toBe(
        query.get("metric") === "reached_audience_demographics" ? "this_month" : null
      );
  });

  it("doesn't ask below 100 followers", async () => {
    const fetchMock = instagram({});
    const { reached, why } = await getAudience(context, 2);
    expect(reached).toBeNull();
    expect(why.reached).toBe("Instagram only says this from 100 followers on.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives the reason when Instagram has nothing or refuses", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    instagram({});
    expect((await getAudience(context, 500)).why.reached).toBe(
      "Instagram has no count yet. It needs 100 people reached in 30 days, and is up to two days behind."
    );
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: { message: "No permission", type: "", code: 10 } }, { status: 400 })
    );
    expect((await getAudience(context, 500)).why.followers).toMatch(/Reconnect it/);
  });
});
