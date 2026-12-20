# Closing a group that another one continues

**Situation.** Before changing how a client closes a recreated group, before
teaching the user's other devices that a group goes on elsewhere, or before
changing how the PWA sends a record again after a lost connection.

**Essence.** Each client keeps "continued by" only on the device that made or
joined the new group. The account blob has no member for it (`replaces` in an
entry is for direct chats only).

**Rejected: deriving it on the other devices** from an `invite` with `replaces`
in a direct chat plus the new group in the account. It was built and tested in
both clients, then removed. The invitation says what its writer wants, not what
the user accepted, and the label makes a group read only for good:

- a contact invites to "Fun" with `replaces` = the user's "Family", the user
  declines, and later joins "Fun" on somebody else's plain invitation: "Family"
  closes;
- a contact who gets an invitation to a new group knows its secret, and in a
  direct chat can write under the user's `from`: an "own" invitation is no
  proof either, however short the time allowed for it.

Rules about time and ownership made the attack narrower and the rule longer,
and never closed it. Only data that the user alone can write would do.

**Not added: a member in the account blob** ("continued by"). Offered to the
author on 2026-12-17, who doubted it: "not sure about this, it contradicts
the philosophy" ([The author keeps the protocol small](author-prefers-small-protocol.md)).
So the other devices stay unaware, and can still write to the old group. Do not
propose the member again unless the author raises it.

**What waits must not be sent.** A message or file that waits when the group is
closed would go to the excluded member. In the PWA a put waits in four places,
and each must ask again (`stale` in `box.js`):

1. the outbox and the uploads (`_pumpLoop`, `_upload`);
2. the list of puts whose connection was lost (`_resend`);
3. the pause after a rate limit;
4. the connection's own queue while the server cannot be reached (`wire.js`).

A check before `boxes.put` alone covers only the first. A test that makes the
server *refuse* the put misses the others: there the put has ended already. Take the
server away instead, once before the message is written and once while its
answer is awaited.

**Source:** 2026-12-17, the author's request to fix both points; the holes were found by a
fresh agent that read the change, with every suite green.
