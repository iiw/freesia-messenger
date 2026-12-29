<p align="center"><img src="docs/images/freesia-logo.png" alt="Freesia logo: a bouquet of white freesias" width="220"></p>

# Freesia Messenger

An end-to-end encrypted messenger built on cyber-libertarian principles.

[Website](https://freesia-messenger.org) · [Web app](https://freesia-web.org) · [Protocol specification](https://iiw.github.io/freesia-messenger/)

## Philosophy

Freedom online should not depend on anyone's permission or good behavior. It should rest on code that anyone can read and run.

Freesia gives you independence, not anonymity. It protects ties between people who already trust each other.

A Freesia server is a box for encrypted data. It never holds a key, so it cannot read your messages or forge them. It does see who connects, when, and how much. We say this openly. A tool that hides its weak spots asks for blind trust.

You need no account. We never ask for a phone number, an email or a name. Your identity is a random key that only you hold. Keep it in a password manager or print it as a QR code. Nobody can reset it: lose it and the account is gone.

You add people by sharing a chat key. Scan its QR code when you meet, or send it as text through a channel you already trust. With no directory to search, strangers cannot reach you.

In a group, nobody can write in the name of someone you know. Each message carries a mark for every contact of its author, and only that contact can check it. The mark convinces you and no one else, so your words cannot be turned into proof against you.

Every key in Freesia is a secret shared only by those who use it. There are no public keys, on principle. Chat keys pass from hand to hand, so no server can swap them. Symmetric ciphers also need fewer mathematical assumptions, and quantum computers do not break them.

Nobody can prove that a cipher has no backdoor, so we look at the record. Public-key cryptography rests on hard math problems with a lot of structure, and structure is where a weakness can hide. That has happened. Dual_EC_DRBG, a random number generator built on elliptic curves, was a NIST standard until 2014, and it is widely held to carry an NSA backdoor. The NIST curves P-256 and P-384 come from seed values that the NSA never explained. No case like this is known for symmetric ciphers by independent authors.

We choose cryptography the way we choose whom to trust. The Freesia protocol uses only algorithms designed in public by independent researchers: XChaCha20-Poly1305 and BLAKE2b. Nothing in it comes from the NSA or other spy agencies. Their math may be sound, but a privacy tool should not lean on the people it protects you from. Only the HTTPS and push layers around it follow the usual standards, NSA designs included.

Anyone can run a server or host the client from source, and servers accept every copy of the client. A server belongs to whoever runs it, and the owner decides who gets an invite and how much space. If you dislike the rules, use another server or start your own.

You never have to trust our code. Open a client someone hosts, if that is enough for you. If not, host it yourself from source and read it first. If you still have doubts, take the specification and write your own client from scratch. That is why the specification came first, before any code: the protocol belongs to everyone who can read it, not to us.

We keep the system small: one kind of object and a few commands, little enough for one person to read and check. The server stays as simple as it can be: it stores and numbers records and guarantees nothing more. Keeping your devices in step is the clients' work, so the clients carry most of the rules. A tool you cannot understand makes you depend on whoever can.

The code is open under the MIT license. Fork it the day you disagree with us.

## By design

Some limits are deliberate. Each is a price we chose to pay.

There is no federation: servers never talk to each other. A chat lives on the server of whoever started it, and every member connects there directly. The network has no center, but each chat has one: the owner of its server. Federation looks like freedom, but it copies each conversation to every server involved, so more owners learn who talks to whom. Servers must then trust each other, which brings blocklists and, in the end, a few big servers that everyone else must obey, as happened with email. In Freesia the servers stay apart, and people move between them. Chats stay where they are: on a new server you start new ones, and your old history stays on your devices. You can also export a chat to a file and open it later, read only. The client never copies your history anywhere on its own.

Your history survives one failure, not two. If the server dies, your devices keep what they have. If a device dies, a new one gets everything back from the server. If both are lost at once, only exported files remain. Files you never opened exist only on the server.

We accept these limits too:

- The server can delay, drop or reorder messages. Preventing that would make the protocol far bigger.
- There is no forward secrecy: it cannot coexist with a history that a new phone reads with your key alone. If a chat key leaks, the whole chat leaks, past and future, even from a copy of the server stolen years before. Keys change by hand.
- Whoever sees a chat key, as a QR code or as text, can read the chat unnoticed. Show it briefly, never photograph it, and send it as text only through a channel you trust.
- A group shares one key, so a removed member reads on until the group is recreated. A member who is not your contact is just a name.
- Your key is guarded by your device lock and nothing else. Protecting the phone is the phone's job.
- The server does not know who writes, so any member can use up the chat creator's space.
- Nobody can prove a client hosted by someone else is honest. If in doubt, host your own, read it, or write your own from the specification.
- The client and the server need HTTPS certificates, the one outside authority we cannot remove. A refused certificate cuts you off, and a wrongly issued one lets someone serve a fake client. Certificate authorities and domain registrars are many, and you can switch.
- Push tells Apple and Google when a message arrives and shows the server which chats share a device. Owners can turn it off, and you can refuse it.

## Build your own

The first commit of this repository holds documents and no code: the protocol specification, written as an IETF Internet-Draft, its test vectors, and the plan for our own server and client. It carries the tag `draft-buzanov-freesia-00`.

You can start from that commit. Fork it, give the specification in [`spec/`](spec/) to your own AI agent or read it yourself, and write a server or a client in any language. You need none of our code. If your implementation follows the draft and passes the test vectors, it works with ours: your client talks to our server, and our client talks to yours.

The draft is the contract. The code that comes later in this repository is one implementation of it, not the definition. Where our code and the draft disagree, our code is wrong.

## Documentation

- [Protocol specification](https://iiw.github.io/freesia-messenger/): the Internet-Draft `draft-buzanov-freesia`, as a web page; in the repository, its [Markdown source](spec/draft-buzanov-freesia.md), [text](spec/draft-buzanov-freesia.txt), [HTML](spec/draft-buzanov-freesia.html) and [test vectors](spec/test-vectors.json)
- [Implementation plan](freesia-plan.md): decisions, server, client, admin API, stages
- [Architecture](docs/architecture.md)
- [Repository layout](docs/repo_organisation.md)
- [Related projects](docs/related_projects.md): what Freesia shares with SimpleX, Nostr, Olvid, Briar and Meshtastic, and where it differs

## License

[MIT](LICENSE)
