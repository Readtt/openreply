import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockFindMany, mockFindFirst, mockUpdate, mockQueueAdd } = vi.hoisted(() => ({
  mockFindMany: vi.fn(),
  mockFindFirst: vi.fn(),
  mockUpdate: vi.fn(),
  mockQueueAdd: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: {
    dmLog: { findMany: mockFindMany, findFirst: mockFindFirst, update: mockUpdate },
  },
}));

vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: mockQueueAdd }),
}));

import {
  refiledRefusalMessage,
  retryMisfiledRefusals,
} from "@/lib/queue/retry-misfiled-refusals";

const misfiled =
  "Message delivery is unconfirmed; automatic retries stopped. Inspect the Instagram inbox before retrying. Service temporarily unavailable (/v25.0/ig_456/messages) [code=2 sub=1545133 type=OAuthException trace=x]";

function log(overrides: Record<string, unknown> = {}) {
  return {
    id: "log_1",
    automationId: "auto_789",
    commentId: "comment_555",
    commentText: "Skill",
    commenterId: "commenter_999",
    commenterName: "commenter_user",
    errorMessage: misfiled,
    attempts: 1,
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    automation: {
      isActive: true,
      postId: "media_101",
      instagramAccountId: "ig_account_row_1",
      instagramAccount: { instagramId: "ig_456" },
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFindFirst.mockResolvedValue(null);
  mockUpdate.mockResolvedValue({});
  mockQueueAdd.mockResolvedValue({});
});

describe("refiling refusals logged as unconfirmed", () => {
  it("only picks up refusals still marked unconfirmed", async () => {
    mockFindMany.mockResolvedValue([]);
    await retryMisfiledRefusals();
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: "FAILED",
          dmDeliveryUnconfirmed: true,
          errorMessage: { contains: "sub=1545133" },
        },
      })
    );
  });

  it("refiles a recent one and sends its comment through the worker again", async () => {
    mockFindMany.mockResolvedValue([log()]);

    expect(await retryMisfiledRefusals()).toEqual({ refiled: 1, requeued: 1 });

    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: "log_1" },
      data: {
        dmDeliveryUnconfirmed: false,
        errorMessage: expect.stringMatching(
          /^Instagram won't deliver a button message to someone who doesn't follow you\. Service temporarily unavailable/
        ),
      },
    });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-comment",
      {
        instagramAccountId: "ig_456",
        accountConnectionId: "ig_account_row_1",
        commentId: "comment_555",
        commentText: "Skill",
        commenterId: "commenter_999",
        commenterName: "commenter_user",
        mediaId: "media_101",
        source: "POLLING",
        retryRefusedDm: true,
      },
      { jobId: "refusal_retry_log_1" }
    );
  });

  it("only refiles comments past Instagram's seven-day private-reply window", async () => {
    mockFindMany.mockResolvedValue([
      log({ createdAt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }),
    ]);
    expect(await retryMisfiledRefusals()).toEqual({ refiled: 1, requeued: 0 });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("leaves alone someone who got the DM from a later comment", async () => {
    mockFindMany.mockResolvedValue([log()]);
    mockFindFirst.mockResolvedValue({ id: "later_sent" });
    expect(await retryMisfiledRefusals()).toEqual({ refiled: 1, requeued: 0 });
    expect(mockFindFirst).toHaveBeenCalledWith({
      where: {
        automationId: "auto_789",
        commenterId: "commenter_999",
        status: "SENT",
        createdAt: { gt: expect.any(Date) },
      },
      select: { id: true },
    });
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it.each(["reveal:commenter_999", "dm:mid_1"])(
    "only refiles a button tap or DM reply logged as %s, which has no comment to reply to",
    async (commentId) => {
      mockFindMany.mockResolvedValue([log({ commentId })]);
      expect(await retryMisfiledRefusals()).toEqual({ refiled: 1, requeued: 0 });
      expect(mockUpdate).toHaveBeenCalledTimes(1);
      expect(mockQueueAdd).not.toHaveBeenCalled();
    }
  );

  it("skips paused campaigns", async () => {
    mockFindMany.mockResolvedValue([
      log({ automation: { ...log().automation, isActive: false } }),
    ]);
    expect(await retryMisfiledRefusals()).toEqual({ refiled: 1, requeued: 0 });
  });

  it("restores the mark when the retry can't be queued, so the next start tries again", async () => {
    mockFindMany.mockResolvedValue([log()]);
    mockQueueAdd.mockRejectedValue(new Error("Redis unavailable"));

    await expect(retryMisfiledRefusals()).rejects.toThrow("Redis unavailable");

    expect(mockUpdate).toHaveBeenLastCalledWith({
      where: { id: "log_1" },
      data: { dmDeliveryUnconfirmed: true, errorMessage: misfiled },
    });
  });

  it("keeps a message that never had the unconfirmed prefix", () => {
    expect(refiledRefusalMessage("Service temporarily unavailable [code=2 sub=1545133]")).toBe(
      "Instagram won't deliver a button message to someone who doesn't follow you. Service temporarily unavailable [code=2 sub=1545133]"
    );
  });
});
