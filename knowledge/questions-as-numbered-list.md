# Ask questions as a numbered list in the chat

## Situation

There are open questions for the author: design choices, unclear requirements, several decisions at once. Applies to every task in this project.

## Solution

- Write the questions in one chat message as a plain numbered list, with short options under each and a recommendation where there is one.
- Do not use the interactive questionnaire form (the AskUserQuestion tool).
- Expect answers by number in one reply, for example "1 — option b, 3 — by design", and match them back to the list.
- Make each question answerable without opening the draft. Before the options, explain in plain words the mechanism it is about, a concrete example of what goes wrong without the change, and what the change costs. A bare term from the draft or a review ("comparison code", "rotate the invite code") comes back as "clarify" or "describe the logic" and costs a round trip.
- Spell out terms whose everyday meaning differs from the protocol's. "Invite code" reads as a code one user gives others to invite them into a chat; in Freesia it is the server owner's pass that lets a user create things (account, chats, groups) on that server, and people are brought into chats with chat keys and group invitations instead. Say so in one sentence, with an example (the owner gives Anna a code; Boris joins Anna's chat with her key and needs no code), whenever a question touches invite codes.

## Rejected options

- **The questionnaire form.** The author interrupted it and asked for the questions as a list, not as a questionnaire: a list lets them answer several questions at once and in free form.

## Source

Planning sessions, December 2026. The author's words (translated): "as a list, not as a questionnaire". On 2026-12-10 two of seven questions came back unanswered: "I don't understand yet how to answer, clarify" (comparison code) and "Is the invite code one for all chats? Describe the logic of invite codes" (code rotation). On 2026-12-11, after the logic was described, the author asked: "is the invite code the code by which a person invites others to create a chat, or what?"
