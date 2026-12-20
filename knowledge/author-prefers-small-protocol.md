# The author keeps the protocol small

## Situation

You are about to recommend that the protocol gain a new command, member or mechanism, especially to handle a rare failure or abuse. Does not apply to fixes of contradictions or gaps in rules the draft already has.

## Essence

When a protocol addition competes with a remedy that needs no protocol change, the author has chosen the remedy without a protocol change, even when it was costly for users and went against the recommendation:

- 2026-12-11, leaked invite code. Option (a) was code replacement with a new `move` command, so that the user's client moves its own boxes to the new code; I recommended it. Option (b) added no new mechanism: the operator deletes the code, and the user starts again with a new account box and new chats, exchanging keys with every contact anew. The history stays on the devices as archives. The author chose (b).
- The plan states that the protocol "changes only when a new feature needs it" (freesia-plan.md, 3.11).
- 2026-12-11, after a re-check found 17 problems in rules added to fix earlier findings, the author said: "Постарайся не добавлять новых правил, а наоборот уменьшать их количество, но так чтобы это исправляло проблемы и сохраняло ключевой функционал." Fixes by addition had produced new findings in every round (11, 10, 17).

- 2026-12-11, on why the client state rules are complex: the author wants the server as simple and minimal as possible, and it cannot guarantee delivery. No coordinator between devices will be added, by design. The complexity of the client state rules (blob updates, master-secret change, authorship bindings) is accepted as the price, part of the protocol's philosophy. The author's words: "наш сервер не может это гарантировать, и я считаю что сервер как раз таки должен быть максимально простым и минимальным", "Координатора не добавляю осознанно." Do not propose moving logic to the server or adding a coordinator. This principle is in the README, in the plan's "Server role" row and in the draft's Design Notes.

The general rule started as a hypothesis from one choice; the author's explicit instruction of 2026-12-11 confirms it.

## Solution

- For a rare case, put the option without a protocol change first among the alternatives, with its real cost to users, and do not present a protocol addition as the obvious default.
- "Fewer rules" means removing rules that are truly redundant (restated or implied by another rule) or contradictory, not redesigning working mechanisms. On 2026-12-11 I proposed seven simplifications that changed behaviour (dropping `rev`, the cross-device repair, `moved`, firm bindings, files box re-creation); the author answered: "давай без фанатизма, нужно убирать только такие правила, которые по-настоящему избыточны и противоречивы". Fix a finding with the smallest change; remove duplicates and contradictions freely; propose a redesign only when the author asks.
- Recommend an addition only when the case is common, or when the remedy without it loses something irreplaceable (history, contacts, access).
- Record the rejected addition and the reason in the plan's section 9 ("Deviations from what was discussed"), so that it is not proposed again.

## Source

Writing draft-buzanov-freesia-00, 2026-12-11. The author's answer: "1б" (no new mechanism for a leaked invite code), after option (a) was described with its cost: a new protocol command, a draft section, a server command and client logic.

Example (2026-12-12): the server stays silent while its database is down, and clients may take that silence, or a proxy cutting the connection before `hi`, as a refusal. A fresh draft rule ("only a 1008 close before `hi` is a refusal") was proposed; the author declined it: "просто нужно позволить через интерфейс клиента вручную повторять попытку переподключения, без правки черновика". Fix such cases in the client's interface first. The author's rule behind it: "можно же не зашивать в драфт все проблемы по реализации": a problem of one implementation (how long to wait, when to give up, how to recover) is solved in that implementation; the draft changes only when two implementations could not work together otherwise.
