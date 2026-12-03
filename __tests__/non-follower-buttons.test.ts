import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockFindFirst, mockCreate, redis } = vi.hoisted(() => {
  const hashes = new Map<string, Map<string, string>>();
  const redis = {
    hashes,
    multi() {
      const ops: (() => void)[] = [];
      const chain = {
        hset(key: string, field: string, value: string) {
          ops.push(() => {
            if (!hashes.has(key)) hashes.set(key, new Map());
            hashes.get(key)!.set(field, value);
          });
          return chain;
        },
        expire() {
          return chain;
        },
        async exec() {
          ops.forEach((op) => op());
          return [];
        },
      };
      return chain;
    },
    async hgetall(key: string) {
      return Object.fromEntries(hashes.get(key) ?? []);
    },
    // Stands in for the compare-and-delete script.
    async eval(
      _script: string,
      _keys: number,
      key: string,
      field: string,
      expected: string
    ) {
      const hash = hashes.get(key);
      if (hash?.get(field) !== expected) return 0;
      hash.delete(field);
      return 1;
    },
  };
  return { mockFindFirst: vi.fn(), mockCreate: vi.fn(), redis };
});

vi.mock("@/lib/db/client", () => ({
  prisma: {
    operationalEvent: { findFirst: mockFindFirst, create: mockCreate },
  },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => redis,
}));

import { MetaApiError, PermissionError } from "@/lib/meta/client";
import {
  classifySendError,
  hasLegacyUnconfirmedDelivery,
  isConfirmedSendRejection,
  isNonFollowerButtonRefusal,
  isPermanentSendRejection,
} from "@/lib/instagram/delivery-errors";
import {
  awaitTypedReply,
  clearTypedReply,
  pendingTypedReplies,
  recordButtonRefusal,
  refusesButtonsToNonFollowers,
  withTypedReplyHint,
} from "@/lib/instagram/non-follower-buttons";

const refusal = new MetaApiError(
  2,
  1545133,
  "trace",
  "Service temporarily unavailable [code=2 sub=1545133 type=OAuthException trace=trace]"
);

beforeEach(() => {
  vi.clearAllMocks();
  redis.hashes.clear();
  mockCreate.mockResolvedValue({});
});

describe("classifying the non-follower button refusal", () => {
  it("is a confirmed, permanent rejection despite its 'temporarily unavailable' text", () => {
    expect(isNonFollowerButtonRefusal(refusal)).toBe(true);
    expect(isConfirmedSendRejection(refusal)).toBe(true);
    expect(isPermanentSendRejection(refusal)).toBe(true);
    expect(classifySendError(refusal)).toBe(refusal);
  });

  it("leaves other code 2 errors uncertain", () => {
    const unknown = new MetaApiError(2, undefined, "t", "Service temporarily unavailable");
    expect(isNonFollowerButtonRefusal(unknown)).toBe(false);
    expect(isConfirmedSendRejection(unknown)).toBe(false);
    expect(classifySendError(unknown)).not.toBe(unknown);
  });

  it("treats a comment whose private reply is used up as permanent", () => {
    const used = new PermissionError("The comment is invalid for a private reply", "t", 2534025);
    expect(isPermanentSendRejection(used)).toBe(true);
    expect(isPermanentSendRejection(new PermissionError("Other", "t", 2534001))).toBe(false);
  });

  it("does not read logged refusals as legacy unconfirmed deliveries", () => {
    expect(
      hasLegacyUnconfirmedDelivery(
        "Message delivery is unconfirmed; automatic retries stopped. Service temporarily unavailable (/v25.0/1/messages) [code=2 sub=1545133 type=OAuthException trace=x]"
      )
    ).toBe(false);
    expect(
      hasLegacyUnconfirmedDelivery("Service temporarily unavailable [code=2 sub=- type=OAuthException]")
    ).toBe(true);
  });
});

describe("remembering refused accounts", () => {
  it("looks for this account's refusals in the last 30 days, then caches the answer", async () => {
    mockFindFirst.mockResolvedValue({ id: "event_1" });
    const account = { instagramId: "ig_lookup", workspaceId: "ws_1" };

    expect(await refusesButtonsToNonFollowers(account)).toBe(true);
    expect(await refusesButtonsToNonFollowers(account)).toBe(true);

    expect(mockFindFirst).toHaveBeenCalledTimes(1);
    const { where } = mockFindFirst.mock.calls[0][0];
    expect(where).toMatchObject({
      workspaceId: "ws_1",
      message: { contains: "sub=1545133" },
      payload: { path: ["instagramAccountId"], equals: "ig_lookup" },
    });
    const since = where.createdAt.gte.getTime();
    expect(Date.now() - since).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
    expect(Date.now() - since).toBeLessThan(31 * 24 * 60 * 60 * 1000);
  });

  it("answers no for an account never refused", async () => {
    mockFindFirst.mockResolvedValue(null);
    expect(
      await refusesButtonsToNonFollowers({ instagramId: "ig_clean", workspaceId: "ws_1" })
    ).toBe(false);
  });

  it("checks again a minute after a no, so another worker's refusal is seen soon", async () => {
    vi.useFakeTimers();
    try {
      mockFindFirst.mockResolvedValue(null);
      const account = { instagramId: "ig_recheck", workspaceId: "ws_1" };
      expect(await refusesButtonsToNonFollowers(account)).toBe(false);
      expect(await refusesButtonsToNonFollowers(account)).toBe(false);
      expect(mockFindFirst).toHaveBeenCalledTimes(1);

      mockFindFirst.mockResolvedValue({ id: "event_2" });
      vi.advanceTimersByTime(61 * 1000);
      expect(await refusesButtonsToNonFollowers(account)).toBe(true);
      expect(mockFindFirst).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not throw when the lookup fails", async () => {
    mockFindFirst.mockRejectedValue(new Error("Database unavailable"));
    expect(
      await refusesButtonsToNonFollowers({ instagramId: "ig_down", workspaceId: "ws_1" })
    ).toBe(false);
  });

  it("records a refusal the lookup will find, and knows it at once", async () => {
    const account = { instagramId: "ig_refused", workspaceId: "ws_1" };
    await recordButtonRefusal(account, "comment private reply");

    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: "ws_1",
        message: expect.stringContaining("sub=1545133"),
        payload: { instagramAccountId: "ig_refused", where: "comment private reply" },
      }),
    });
    expect(await refusesButtonsToNonFollowers(account)).toBe(true);
    expect(mockFindFirst).not.toHaveBeenCalled();
  });
});

describe("typed replies standing in for a button tap", () => {
  it("adds the reply hint to the button's words", () => {
    expect(withTypedReplyHint("Hey, tap below ", "send me the link")).toBe(
      'Hey, tap below\n\nReply "send me the link" to continue.'
    );
    expect(withTypedReplyHint("", "i'm following")).toBe(
      'Reply "i\'m following" to continue.'
    );
  });

  it("remembers what the button would have sent, per person and campaign", async () => {
    await awaitTypedReply({
      instagramAccountId: "ig_1",
      userId: "user_1",
      automationId: "auto_1",
      payload: "followcheck:auto_1:open",
    });

    const waits = await pendingTypedReplies("ig_1", "user_1");
    expect(waits).toEqual([
      {
        automationId: "auto_1",
        payload: "followcheck:auto_1:open",
        sentAt: expect.stringMatching(/^\d+$/),
      },
    ]);
    expect(await pendingTypedReplies("ig_1", "someone_else")).toEqual([]);

    await clearTypedReply("ig_1", "user_1", waits[0]);
    expect(await pendingTypedReplies("ig_1", "user_1")).toEqual([]);
  });

  it("keeps a newer wait that replaced the one being cleared", async () => {
    const stale = { automationId: "auto_1", payload: "followcheck:auto_1:open", sentAt: "1" };
    await awaitTypedReply({
      instagramAccountId: "ig_1",
      userId: "user_1",
      automationId: "auto_1",
      payload: "followcheck:auto_1",
    });

    await clearTypedReply("ig_1", "user_1", stale);

    expect(await pendingTypedReplies("ig_1", "user_1")).toEqual([
      expect.objectContaining({ payload: "followcheck:auto_1" }),
    ]);
  });

  it("never fails a delivered message because Redis is down", async () => {
    const multi = vi.spyOn(redis, "multi").mockImplementationOnce(() => {
      throw new Error("Redis unavailable");
    });
    await expect(
      awaitTypedReply({
        instagramAccountId: "ig_1",
        userId: "user_1",
        automationId: "auto_1",
        payload: "reveal:auto_1:open",
      })
    ).resolves.toBeUndefined();
    multi.mockRestore();
  });
});
