/**
 * Before subcode 1545133 was understood, the worker filed Instagram's refusal
 * to send a button to a non-follower as "delivery unconfirmed". That stops
 * every retry and keeps the polling sweep away from the comment for good. But
 * nothing was delivered (the recipients' threads are empty), so those logs are
 * refusals, and the person never got anything.
 *
 * This refiles them as refusals and gives each comment still inside
 * Instagram's seven-day private-reply window one more pass through the worker,
 * which now sends plain text to people not known to follow. Instagram may
 * already count the refused attempt as the comment's one private reply; then
 * the pass fails with 2534025 and is logged as such.
 *
 * It runs when the worker starts and only touches logs still marked
 * unconfirmed. The pass itself replaces that mark, so each comment is retried
 * at most once.
 */

import { prisma } from "@/lib/db/client";
import { NON_FOLLOWER_BUTTON_SUBCODE } from "@/lib/instagram/delivery-errors";
import { getDMQueue } from "./client";
import { MAX_COMMENT_SEND_ATTEMPTS } from "./comment-delivery";

// Instagram allows a private reply within seven days of the comment. A log is
// written when the comment is processed, at most a little after it was left.
const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000;
const SYNTHETIC_COMMENT_ID = /^(?:reveal|dm):/;
const UNCONFIRMED_PREFIX =
  "Message delivery is unconfirmed; automatic retries stopped. Inspect the Instagram inbox before retrying. ";

export function refiledRefusalMessage(errorMessage: string): string {
  const detail = errorMessage.startsWith(UNCONFIRMED_PREFIX)
    ? errorMessage.slice(UNCONFIRMED_PREFIX.length)
    : errorMessage;
  return `Instagram won't deliver a button message to someone who doesn't follow you. ${detail}`;
}

export async function retryMisfiledRefusals(): Promise<{
  refiled: number;
  requeued: number;
}> {
  const logs = await prisma.dmLog.findMany({
    where: {
      status: "FAILED",
      dmDeliveryUnconfirmed: true,
      errorMessage: { contains: `sub=${NON_FOLLOWER_BUTTON_SUBCODE}` },
    },
    select: {
      id: true,
      automationId: true,
      commentId: true,
      commentText: true,
      commenterId: true,
      commenterName: true,
      errorMessage: true,
      attempts: true,
      createdAt: true,
      automation: {
        select: {
          isActive: true,
          postId: true,
          instagramAccountId: true,
          instagramAccount: { select: { instagramId: true } },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  const windowStart = Date.now() - PRIVATE_REPLY_WINDOW_MS;
  let requeued = 0;

  for (const log of logs) {
    // Someone who commented again and got the DM that time needs nothing more.
    const reachedSince = await prisma.dmLog.findFirst({
      where: {
        automationId: log.automationId,
        commenterId: log.commenterId,
        status: "SENT",
        createdAt: { gt: log.createdAt },
      },
      select: { id: true },
    });
    // Button taps and DM keyword replies are logged under ids like
    // `reveal:<user>` and `dm:<message>`. They are not comments and have no
    // private reply to retry, so they are only refiled.
    const isComment = !SYNTHETIC_COMMENT_ID.test(log.commentId);
    const retry =
      isComment &&
      !reachedSince &&
      log.createdAt.getTime() >= windowStart &&
      log.automation.isActive &&
      Boolean(log.automation.postId) &&
      log.attempts < MAX_COMMENT_SEND_ATTEMPTS;

    await prisma.dmLog.update({
      where: { id: log.id },
      data: {
        dmDeliveryUnconfirmed: false,
        errorMessage: refiledRefusalMessage(log.errorMessage ?? ""),
      },
    });
    if (!retry) continue;

    try {
      await getDMQueue().add(
        "process-comment",
        {
          instagramAccountId: log.automation.instagramAccount.instagramId,
          accountConnectionId: log.automation.instagramAccountId,
          commentId: log.commentId,
          commentText: log.commentText,
          commenterId: log.commenterId,
          commenterName: log.commenterName ?? undefined,
          mediaId: log.automation.postId as string,
          source: "POLLING",
          retryRefusedDm: true,
        },
        { jobId: `refusal_retry_${log.id}` }
      );
      requeued += 1;
    } catch (error) {
      // Put the mark back so the next start tries again.
      await prisma.dmLog
        .update({
          where: { id: log.id },
          data: { dmDeliveryUnconfirmed: true, errorMessage: log.errorMessage },
        })
        .catch(() => {});
      throw error;
    }
  }

  return { refiled: logs.length, requeued };
}
