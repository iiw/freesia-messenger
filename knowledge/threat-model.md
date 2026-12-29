# Freesia's threat model and settled security decisions

## Situation

Judging a risk, reviewing the design, or weighing a security change: is the threat in scope?

## Essence

The author defines the goal as independence from third parties and secrecy from them: platforms, key servers, providers, the server operator, network observers, whoever obtains server data or backups. Physical coercion and seized or unlocked devices are explicitly out of scope.

So:

- Device seizure, per-device revocation, post-compromise security against a compromised device: out of scope. Do not raise them as main risks.
- Insider issues (a group member writing under another's name, removing members) are usability costs, not threats.
- In scope: a key or master secret held by a third party. Examples: a key sent as text through another messenger or e-mail, the master secret in a cloud password manager, the operator's stored ciphertext and backups combined with a key that leaks later, a web client served by someone who can change it, push services, CAs, registrars, app stores.

The protocol has no public-key cryptography because the author does not trust it. In their words, "I sincerely do not believe that public-key cryptography contains no backdoors, and that cannot be proven." This premise is fixed. Never propose a fix that needs a public-key step, such as X25519, ML-KEM or signatures for rekeying or authentication. Suggestions that stay symmetric are fine: hash ratchets, keys split across channels, a passphrase KDF. Public-key crypto appears only in the infrastructure (TLS, VAPID), where it protects no message content. Push carries no payload.

## How to apply

Before ranking risks or proposing a change, check it against this model and against the decisions below. Do not propose them again.

On 2026-12-11 the author rejected, as departures from the original idea:

- a chat key made of two parts sent through two channels;
- epochs with a hash ratchet, which would give forward secrecy;
- self tags in direct chats.

The author also accepted these dependencies deliberately, and nothing will be done about them:

- a client served to the browser;
- push through Apple, Google and Mozilla;
- TLS certificates and domain registrars.

The author's answer to the browser-client risk: trust in client code is optional. A user can host the client from source, audit it, or write their own client from the draft. That is why the draft comes first, before any code. The author calls this a founding principle of the project. It is now in the README philosophy and in the plan's "Trust in code" row. In the author's words: "A person can not only skip downloading the browser client: they can take it from the sources, audit it, and if they still do not trust it, take the draft and write the client themselves from scratch."

There will be no app store versions; the plan's Client row records this.

Decided on 2026-12-11: the master secret in a cloud password manager is the user's choice. The client does not care where the key is kept. It shows the key masked like a password, with a copy button, and adds no passphrase wrapping. The author's words: "the user will copy it there by hand. The app should not care about that; it should only offer a button to copy the key and hide it behind asterisks like a password". This is in the plan, section 5, step "Save key".

Decided on 2026-12-12: a push about the user's own message reaching the user's other devices is accepted. The server must not know which devices belong to one person, so it cannot tell them apart. A device avoids pushes only through `here` while it is on screen; a service worker cannot drop a push after it arrives (the push is empty, and Safari requires a notification for every push). The author: "That suits me."

Rejected on 2026-12-21: disappearing messages, a per-chat timer after which clients delete messages locally and with `del upto` on the server. The author: "it contradicts the project's philosophy, and the server cannot delete anything". History is the value the design keeps (README: "Your history survives one failure, not two"), and the server never deletes on its own. The author's own idea from the same talk, a live mode that the server forwards to current subscribers without storing, does not delete anything; it was only discussed, not decided.

## Pitfalls

- "You never have to trust our code" (README) is about clients. The server holds no key, so a prebuilt server image or binary changes nothing for the secrecy of messages; only the operator would trust our build, about what it logs. Do not argue against publishing server builds on trust grounds.
- The server is not blind: it sees who connects, when and how much (README). Never describe Freesia publicly as a server that knows nothing about its users.
- What outsiders will argue about first is the absence of public-key cryptography (above), not "rolling your own crypto".

## Source

Writing draft-buzanov-freesia-00, 2026-12-11, in answer to a review that named device seizure as the main risk. The author also said, after the rejected changes: "That is already a departure from my original idea." The author's words on the threat model: "I am not making a messenger for staying secret when someone grabs your hand, but for being independent of third parties and secret from third parties."
