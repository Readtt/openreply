import type { Prisma } from "@/app/generated/prisma/client";
import {
  MetaApiError,
  RateLimitError,
  TokenExpiredError,
} from "@/lib/meta/client";
import {
  ZernioApiError,
  ZernioDeliveryUnconfirmedError,
} from "@/lib/zernio/client";

export class DeliveryUnconfirmedError extends Error {
  constructor(error: unknown) {
    const detail =
      error instanceof Error ? error.message : "Unknown send outcome";
    super(
      `Message delivery is unconfirmed; automatic retries stopped. Inspect the Instagram inbox before retrying. ${detail}`,
    );
    this.name = "DeliveryUnconfirmedError";
  }
}

export function isDeliveryUnconfirmed(
  error: unknown,
): error is DeliveryUnconfirmedError | ZernioDeliveryUnconfirmedError {
  return (
    error instanceof DeliveryUnconfirmedError ||
    error instanceof ZernioDeliveryUnconfirmedError
  );
}

// Instagram refuses a message with a button (or any template or attachment)
// to someone who doesn't follow the account. Meta enforces this on some
// accounts only. The refusal arrives as code 2 (sometimes 10) with subcode
// 1545133 and the text "Service temporarily unavailable", but it is not
// temporary and nothing is delivered: the person's thread stays empty. On a
// private reply it also uses up the comment's one private reply, so a retry on
// the same comment fails with 2534025.
export const NON_FOLLOWER_BUTTON_SUBCODE = 1545133;
// "The comment is invalid for a private reply": the comment's one private
// reply is already used, so no retry can succeed.
const PRIVATE_REPLY_USED_SUBCODE = 2534025;

export function isNonFollowerButtonRefusal(error: unknown): boolean {
  return (
    error instanceof MetaApiError &&
    error.subcode === NON_FOLLOWER_BUTTON_SUBCODE
  );
}

// Rejections that will fail the same way however often they are retried.
export function isPermanentSendRejection(error: unknown): boolean {
  return (
    isNonFollowerButtonRefusal(error) ||
    (error instanceof MetaApiError &&
      error.subcode === PRIVATE_REPLY_USED_SUBCODE)
  );
}

// The same, read from a logged error message. Neither the polling sweep nor a
// later job sends the DM again for a comment that failed this way.
export function hasPermanentSendRejection(
  error: string | null | undefined,
): boolean {
  return Boolean(
    error &&
    new RegExp(
      `\\bsub=(?:${NON_FOLLOWER_BUTTON_SUBCODE}|${PRIVATE_REPLY_USED_SUBCODE})\\b`,
    ).test(error),
  );
}

// For the atomic claim and hold writes: leaves out comments whose DM failed
// that way, so a job that read the log before the failure was written can't
// send again. Null-safe: SQL's NOT on a null errorMessage would drop the row.
export const NOT_REFUSED_FOR_GOOD: Prisma.DmLogWhereInput = {
  AND: [NON_FOLLOWER_BUTTON_SUBCODE, PRIVATE_REPLY_USED_SUBCODE].map((sub) => ({
    OR: [
      { errorMessage: null },
      { NOT: { errorMessage: { contains: `sub=${sub}` } } },
    ],
  })),
};

// Only explicit rejections prove that no message was delivered. Meta code 1,
// network failures, invalid responses and local persistence failures do not.
export function isConfirmedSendRejection(error: unknown): boolean {
  if (error instanceof RateLimitError || error instanceof TokenExpiredError)
    return true;
  if (error instanceof ZernioApiError)
    return error.code >= 400 && error.code < 500;
  if (isNonFollowerButtonRefusal(error)) return true;
  return (
    error instanceof MetaApiError && [10, 100, 200, 551].includes(error.code)
  );
}

export function classifySendError(error: unknown): unknown {
  return isDeliveryUnconfirmed(error) || isConfirmedSendRejection(error)
    ? error
    : new DeliveryUnconfirmedError(error);
}

// Old workers logged these uncertain Meta responses as retryable failures.
// A code 2 with subcode 1545133 is a refusal, not an uncertain outcome.
export function hasLegacyUnconfirmedDelivery(
  error: string | null | undefined,
): boolean {
  return Boolean(
    error &&
    /(?:MetaApiError (?:1|2|5\d\d):|\[code=(?:1|2|5\d\d)\b)/.test(error) &&
    !error.includes(`sub=${NON_FOLLOWER_BUTTON_SUBCODE}`),
  );
}
