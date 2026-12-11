# Freesia: related projects

No existing messenger matches Freesia as a whole, but most of its ideas exist somewhere on their own. This page lists the closest projects, what Freesia shares with each of them and where they differ. Compiled in December 2026. Projects change quickly: check each project's own documentation before relying on a detail here.

| Project | What it shares with Freesia | Where it differs |
|---|---|---|
| [SimpleX Chat](https://simplex.chat) | No user identifiers at all. Servers keep no records of users and do not talk to each other: there is no federation. A contact starts from a link or a QR code. Anyone can run a server and still talk to people on other servers. A lost device without a backup means a lost account | Public-key cryptography with ratcheting keys. Servers only relay messages and delete them after delivery, so the history lives only on devices. AGPL license |
| [Nostr](https://github.com/nostr-protocol/nostr) | Relays are independent: the protocol has no exchange and no consensus between them. Anyone can run a relay. A lost key cannot be recovered | The identity is a key pair, and the public key is a permanent, visible identifier. Nostr is a public social network first; private messages are an add-on |
| [Olvid](https://olvid.io) | No phone number, email, account or directory. Contacts are added directly, for example with a QR code in person, or introduced by a mutual contact | Public-key cryptography. The public service runs on the company's servers; the published server code targets one cloud platform (AWS) |
| [Briar](https://briarproject.org) | No directory of users and no company in the middle. Contacts are added by scanning each other's QR codes in person or by exchanging links at a distance | No servers at all: peer-to-peer over Tor, Wi-Fi or Bluetooth. Delivery needs both sides online, unless the recipient runs Briar Mailbox on a spare device. Public-key cryptography |
| [Meshtastic](https://meshtastic.org) | A channel uses one shared symmetric key, passed as a link or a QR code. Whoever has the key reads the channel, and a leaked key exposes all future traffic and any past traffic someone recorded. The project states this trade-off as openly as Freesia does | A LoRa radio mesh, not an internet messenger. Since firmware 2.5, direct messages use public-key cryptography (X25519) |

## What we did not find in any of them

- Symmetric cryptography only, as a principle.
- A private history on the server that a new device reads with one secret, with no account and no public identifier.
- Invite codes with quotas in the protocol itself: a server is its owner's property, and the owner decides who may store data there and how much.
