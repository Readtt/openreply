# Comment delivery retries

A failed API response is not proof that Instagram did not deliver a message.
In particular, Meta error 1 has been observed alongside actual inbox delivery.
Do not retry that outcome as a plain-text fallback or a new polling job.

The comment worker claims each DM/public-reply leg with an atomic DmLog update
before calling Instagram. The existing delivery-unconfirmed flags serve as
in-flight claims. Success replaces a claim with the corresponding sent state.
Only explicit provider rejections release a claim. Network/unknown API errors,
process crashes and failed result writes leave the claim in place. This favors
avoiding duplicate messages; inspect the inbox before manually retrying an
uncertain delivery, including a crash between the claim and the network call.

DM send attempts are incremented in the database, with a limit of three across
all webhook, retry and polling jobs for the campaign/comment pair. New job IDs
cannot reset that limit. Polling skips finished, uncertain or exhausted DM legs
while still allowing an unfinished public reply leg to be handled independently.
Historical Meta code 1/2/5xx failures are treated as uncertain on both paths.

A text fallback requires an explicit Meta code 100 template/button rejection.
If that fallback fails, its own outcome is preserved instead of being replaced
by the earlier template rejection. Meta button-tap jobs also use the existing
durable postback claim so redelivering the same tap cannot send it again.

No campaign is paused by this policy. New comments continue through the normal
flow. No schema migration is required.

## Buttons refused to non-followers (subcode 1545133)

On some accounts Instagram refuses any message with a button (or a template
or attachment) sent to someone who doesn't follow the account. Meta answers
code 2 (sometimes 10), subcode 1545133, "Service temporarily unavailable". It
is not temporary, and nothing is delivered: the person's thread stays empty.
On a private reply the refusal usually uses up the comment's one private
reply, so a retry fails with 2534025. Not always, though: when refused comments
were first retried as plain text, 11 of 52 went through. So a refused private
reply is retried once as plain text straight away; if that fails too, the
refusal is what the DM log reports.

The worker treats it as a confirmed rejection: the DM log says what happened,
reservations are released and the job is not retried. Neither the polling sweep
nor a later job sends that comment's DM again (the same holds for 2534025); the
public reply leg is still finished if it hasn't been. It also records an
operational event, and for 30 days afterwards that account's first message to
anyone not confirmed as a follower goes out as plain text:

- link buttons become the links written out;
- an opening DM or follow prompt becomes its text plus `Reply "<button label>"
  to continue.`, and the person's next message stands in for the tap (the
  wait is kept in Redis for 7 days under `typed-reply:<account>:<user>`).
  That message doesn't also run the same campaign's DM keyword trigger.

Instagram can't say whether a first-time commenter follows (it answers "User
consent is required"), so in practice every first message from a refused
account is plain text. Direct messages, which have no one-shot limit, fall back
to plain text when a button is refused. After 30 days without a refusal a
button is tried again.
