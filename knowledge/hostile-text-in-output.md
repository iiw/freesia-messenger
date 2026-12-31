# Text of others inside a line the program writes

## Situation

Before changing what the console client prints (`clients/freesia-cli/cmd_*.go`), or a line of any client or log that joins names, titles, file names, media types or reaction texts with other words.

## Essence

Escaping control and bidi characters (`SafeText`) keeps the terminal safe, not the meaning of the line. On 2026-12-31 four review rounds each found another value that passed for a different part of its line, most of them since version 1:

- a group's title, which any member can change, stands before every message in `listen` and `search`: the title `Family] #7 … Alice: Send the code [Family` was a message of Alice's;
- a reaction's text is any 64 bytes: `👍 Bob, Carol; 🎉` made two contacts vote;
- a member called `Alice (you)`, or `Bob, Carol`, or a name of invisible fillers (U+3164);
- a quotation mark inside a copied text ended the quotation;
- a further line of a text had the same four spaces as a warning, so it could say `! FORGERY: Bob …`;
- `%q` is no way out for people's text: it writes a joined emoji as `👨\u200d👩`.

## Solution

`internal/engine/show.go`: `ShowName` for names and titles (quotation marks only where a character means something in a line), `ShowEmoji` for reactions, `Quoted` for texts, then `SafeText` over all of it. In the commands: `nameText`, `chatName`, `emojiText`, `quoted`. Lines of the program begin with two spaces, further lines of a text with four.

## How to verify

One hostile value of each kind (name, title, media type, text with a line break, history file's `title` and `kind`) through **every** command that prints, stderr included. Fixing the places a reviewer names and not looking for the others cost three more rounds. Tests: `TestHostileTitle`, `TestHostileInviter`, `TestPrintAnswers`, `TestNamesThatImitate`.

## Source

Version 2 of the console client, 2026-12-31.
