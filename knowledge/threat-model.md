# Freesia's threat model and settled security decisions

## Situation

Judging a risk, reviewing the design, or weighing a security change: is the threat in scope?

## Essence

The author defines the goal as independence from third parties and secrecy from them: platforms, key servers, providers, the server operator, network observers, whoever obtains server data or backups. Physical coercion and seized or unlocked devices are explicitly out of scope.

So:

- Device seizure, per-device revocation, post-compromise security against a compromised device: out of scope. Do not raise them as main risks.
- Insider issues (a group member writing under another's name, removing members) are usability costs, not threats.
- In scope: a key or master secret held by a third party. Examples: a key sent as text through another messenger or e-mail, the master secret in a cloud password manager, the operator's stored ciphertext and backups combined with a key that leaks later, a web client served by someone who can change it, push services, CAs, registrars, app stores.

The protocol has no public-key cryptography because the author does not trust it. In their words, "Я искренне не верю в то что public key криптография не содержит бэкдоров - и это доказать нельзя." This premise is fixed. Never propose a fix that needs a public-key step, such as X25519, ML-KEM or signatures for rekeying or authentication. Suggestions that stay symmetric are fine: hash ratchets, keys split across channels, a passphrase KDF. Public-key crypto appears only in the infrastructure (TLS, VAPID), where it protects no message content. Push carries no payload.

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

The author's answer to the browser-client risk: trust in client code is optional. A user can host the client from source, audit it, or write their own client from the draft. That is why the draft comes first, before any code. The author calls this a founding principle of the project. It is now in the README philosophy and in the plan's "Trust in code" row. In the author's words: "Человек может не просто не скачивать браузерный клиент, человек может взять его из исходников, провести аудит, а если все еще не доверяет, он может взять драфт и написать этот клиент самостоятельно с нуля."

There will be no app store versions; the plan's Client row records this.

Decided on 2026-12-11: the master secret in a cloud password manager is the user's choice. The client does not care where the key is kept. It shows the key masked like a password, with a copy button, and adds no passphrase wrapping. The author's words: "пользователь руками его туда скопирует и положит. Приложение об этом не должно заботиться, оно должно только предоставлять кнопку копирования ключа и скрывать его за звездочками как пароль". This is in the plan, section 5, step "Save key".

Decided on 2026-12-12: a push about the user's own message reaching the user's other devices is accepted. The server must not know which devices belong to one person, so it cannot tell them apart. A device avoids pushes only through `here` while it is on screen; a service worker cannot drop a push after it arrives (the push is empty, and Safari requires a notification for every push). The author: "Это меня устраивает."

## Source

Writing draft-buzanov-freesia-00, 2026-12-11, in answer to a review that named device seizure as the main risk. The author also said, after the rejected changes: "Это уже отход от моей первоначальной идеи." The author's words on the threat model: "Я делаю не мессенджер для того чтоб быть секретным когда тебя хватают за руку, а для того чтоб быть независимым от third party и секретным для third party."
