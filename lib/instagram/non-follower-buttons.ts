/**
 * Instagram refuses a message with a button to someone who doesn't follow the
 * account, on the accounts Meta enforces this for (see
 * isNonFollowerButtonRefusal). On a private reply the refusal also uses up the
 * comment's one private reply, so the person can't be reached by retrying as
 * text: the only way through is not to send them a button first.
 *
 * Once an account has been refused, its first message to anyone not confirmed
 * as a follower goes out as plain text that asks them to reply, and their typed
 * reply stands in for the button tap. The refusal is remembered through the
 * operational event it leaves, for 30 days. After that a button is tried
 * again, so an account Meta stops restricting gets its buttons back at the
 * cost of one refused message.
 */

import { prisma } from "@/lib/db/client";
import { getRedisConnection } from "@/lib/queue/client";
import { NON_FOLLOWER_BUTTON_SUBCODE } from "./delivery-errors";

const REFUSAL_MEMORY_MS = 30 * 24 * 60 * 60 * 1000;
// A refusal seen by another worker reaches this one through the database, so
// "not refused" is only trusted briefly: each refused button costs a commenter
// their one private reply.
const REFUSAL_CACHE_MS = 10 * 60 * 1000;
const NO_REFUSAL_CACHE_MS = 60 * 1000;
// Long enough for someone to find a message request days later and answer it.
const TYPED_REPLY_TTL_SECONDS = 7 * 24 * 60 * 60;

type Account = { instagramId: string; workspaceId: string };

const refusalCache = new Map<string, { refuses: boolean; checkedAt: number }>();

export async function refusesButtonsToNonFollowers(
  account: Account
): Promise<boolean> {
  const cached = refusalCache.get(account.instagramId);
  if (
    cached &&
    Date.now() - cached.checkedAt <
      (cached.refuses ? REFUSAL_CACHE_MS : NO_REFUSAL_CACHE_MS)
  ) {
    return cached.refuses;
  }
  try {
    // Worker failures logged before this check existed carry the same subcode
    // in their message, so accounts already refused are recognised at once.
    const event = await prisma.operationalEvent.findFirst({
      where: {
        workspaceId: account.workspaceId,
        createdAt: { gte: new Date(Date.now() - REFUSAL_MEMORY_MS) },
        message: { contains: `sub=${NON_FOLLOWER_BUTTON_SUBCODE}` },
        payload: { path: ["instagramAccountId"], equals: account.instagramId },
      },
      select: { id: true },
    });
    const refuses = Boolean(event);
    refusalCache.set(account.instagramId, { refuses, checkedAt: Date.now() });
    return refuses;
  } catch (error) {
    // The caller has already reserved its send quota; a failed lookup must not
    // strand it. Keep the last answer, or try the button.
    console.error(
      "[DM Worker] Failed to look up button refusals:",
      error instanceof Error ? error.message : error
    );
    return cached?.refuses ?? false;
  }
}

export async function recordButtonRefusal(
  account: Account,
  where: string
): Promise<void> {
  refusalCache.set(account.instagramId, {
    refuses: true,
    checkedAt: Date.now(),
  });
  await prisma.operationalEvent
    .create({
      data: {
        workspaceId: account.workspaceId,
        source: "WORKER",
        level: "WARNING",
        message: `Instagram refused a button message to someone who doesn't follow the account (${where}) [sub=${NON_FOLLOWER_BUTTON_SUBCODE}]. First messages to people not known to follow now go out as plain text.`,
        payload: { instagramAccountId: account.instagramId, where },
      },
    })
    .catch((error: unknown) => {
      console.error(
        "[DM Worker] Failed to record a button refusal:",
        error instanceof Error ? error.message : error
      );
    });
}

/** The words of a button message, as plain text that asks for a typed reply. */
export function withTypedReplyHint(text: string, buttonLabel: string): string {
  const hint = `Reply "${buttonLabel}" to continue.`;
  return text.trim() ? `${text.trim()}\n\n${hint}` : hint;
}

function typedReplyKey(instagramAccountId: string, userId: string): string {
  return `typed-reply:${instagramAccountId}:${userId}`;
}

/**
 * Remember the payload the missing button would have carried, so the person's
 * next message can stand in for the tap. Never throws: the message has already
 * gone out, and failing here must not turn a delivered DM into a failed one.
 */
export async function awaitTypedReply({
  instagramAccountId,
  userId,
  automationId,
  payload,
}: {
  instagramAccountId: string;
  userId: string;
  automationId: string;
  payload: string;
}): Promise<void> {
  const key = typedReplyKey(instagramAccountId, userId);
  try {
    await getRedisConnection()
      .multi()
      .hset(key, automationId, `${Date.now()}|${payload}`)
      .expire(key, TYPED_REPLY_TTL_SECONDS)
      .exec();
  } catch (error) {
    console.error(
      "[DM Worker] Failed to remember a typed-reply prompt:",
      error instanceof Error ? error.message : error
    );
  }
}

export type TypedReplyWait = {
  automationId: string;
  payload: string;
  // When the prompt was sent. Identifies one wait, so two quick messages from
  // the same person continue the flow once, not twice.
  sentAt: string;
};

export async function pendingTypedReplies(
  instagramAccountId: string,
  userId: string
): Promise<TypedReplyWait[]> {
  const fields = await getRedisConnection().hgetall(
    typedReplyKey(instagramAccountId, userId)
  );
  return Object.entries(fields ?? {}).flatMap(([automationId, value]) => {
    const separator = value.indexOf("|");
    if (separator < 0) return [];
    return [
      {
        automationId,
        sentAt: value.slice(0, separator),
        payload: value.slice(separator + 1),
      },
    ];
  });
}

// Deletes a wait only if it is still the same one: the flow it continued may
// already have sent a new plain-text prompt for the same campaign.
const CLEAR_IF_UNCHANGED = `
if redis.call("HGET", KEYS[1], ARGV[1]) == ARGV[2] then
  return redis.call("HDEL", KEYS[1], ARGV[1])
end
return 0`;

export async function clearTypedReply(
  instagramAccountId: string,
  userId: string,
  wait: TypedReplyWait
): Promise<void> {
  await getRedisConnection().eval(
    CLEAR_IF_UNCHANGED,
    1,
    typedReplyKey(instagramAccountId, userId),
    wait.automationId,
    `${wait.sentAt}|${wait.payload}`
  );
}
