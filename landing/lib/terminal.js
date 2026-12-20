// A real freesia-cli session, copied from two terminals on one test server
// (2026-12-19). Only the server address and the invite code are replaced by
// shell variables. It stays in English on every page: the client speaks
// English, and the messages are what Sam and Anna typed.
// Each line: [kind, text]; kind is a prompt ('sam', 'anna'), 'err' for
// stderr or 'out' for stdout.
export const SESSION = [
  ['sam', 'freesia-cli create --server "$SERVER" --invite "$INVITE" --name Sam --key-out sam.key'],
  ['err', 'Keep the account key off this device too (a password manager, paper): without it the account cannot be recovered.'],
  ['out', 'created the account Sam; its key is in sam.key'],
  ['anna', 'freesia-cli create --server "$SERVER" --invite "$INVITE" --name Anna --key-out anna.key'],
  ['err', 'Keep the account key off this device too (a password manager, paper): without it the account cannot be recovered.'],
  ['out', 'created the account Anna; its key is in anna.key'],
  ['sam', 'freesia-cli contact new --title Anna > anna.chat'],
  ['err', 'Whoever sees this key can read the chat. Show it in person, or send it only through a channel you both trust.'],
  ['anna', 'freesia-cli contact add < anna.chat'],
  ['out', 'joined the chat Sam (sbUgh4)'],
  ['sam', 'freesia-cli send Anna "Did the photos from Saturday come through?"'],
  ['out', 'sent to Anna'],
  ['sam', 'freesia-cli file send Anna lake.jpg'],
  ['out', 'sent the file lake.jpg to Anna'],
  ['anna', 'freesia-cli read Sam'],
  ['out', '== Sam (sbUgh4)\n   key exchanged as text\n#1 2026-12-19 16:38 Sam joined as "Sam"\n#2 2026-12-19 16:38 Anna (you) joined as "Anna"\n#3 2026-12-19 16:38 Sam: Did the photos from Saturday come through?\n#4 2026-12-19 16:38 Sam: [file "lake.jpg", 121596 bytes, image/jpeg] (file get sbUgh4 4 OUT)'],
  ['anna', 'freesia-cli send Sam "Got it. Printing it for the kitchen."'],
  ['out', 'sent to Sam'],
];

// From server/README.md: what a server's owner types, after filling in .env
export const HOST = [
  'git clone https://github.com/iiw/freesia-messenger',
  'cd freesia-messenger/server',
  'cp .env.example .env    # then fill it in as server/README.md says',
  'docker compose up -d',
  'docker compose exec server freesia invite create --note Anna',
];
