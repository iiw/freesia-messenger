# Putting pictures into a GitHub issue

## Situation

A GitHub issue (or a comment) needs screenshots. `gh issue create` and `gh issue edit` write text only and cannot upload a picture.

## Solution

1. Take the screenshots with invented people on a throwaway server, never from the author's chats: steps 1 to 6 of [landing-screenshots.md](landing-screenshots.md). Check the PNG with `exiftool`.
2. Create the issue with `gh issue create --label bug --body-file issue.md`. Link code by tag (`blob/v1/...#L897`), not by `main`.
3. Upload the pictures in the built-in browser. The author signs in to GitHub there themselves. Open the issue, "..." in the description's header, "Edit".
4. The editor has no file input until "Paste, drop, or click to add files" is pressed, and then it opens the system's file dialog, which Claude cannot use. Keep the input on the page instead: in the page, replace `HTMLInputElement.prototype.click` with a function that, for `type === 'file'`, appends the input to `document.body` and returns. Press the button, `find` the query `type="file"`, then `file_upload` one picture. Remove the input and press the button again for the next one.
5. About 4 s later the textarea holds `<img ... src="https://github.com/user-attachments/assets/<id>" />`. Take the ids, put `<img width="390" alt="..." src="...">` into the local text and save it with `gh issue edit N --body-file issue.md`. Leave the browser's editor without saving.

For a new issue, upload first: do steps 4 and 5 on `/issues/new`, take the ids from its textarea, leave the page without creating anything, then run `gh issue create` with the finished text. The issue then appears complete at once (done for issue 3).

## How to verify

`https://github.com/user-attachments/assets/<id>` answers 404 to a signed-out `curl` even when all is well. Fetch the issue's page signed out instead: its `<img>` tags hold signed `private-user-images.githubusercontent.com` addresses, which must answer 200 with the same bytes.

## Pitfalls

- Clicking a menu item by `ref` scrolled the page and closed the menu; click it by coordinates.
- `sed` on this Mac is GNU sed: `sed -i '' ...` fails. Use `perl -pi -e` or Python.

## Source

Issue 1 (the false "name looks like another member" warning), 2026-12-22. The author asked for an issue "in English, without private data, without my chats, with made-up screenshots in English".
