# GroupMarks: notes for Claude

Shared group bookmarks with comments. `README.md` explains the project and how to run it. This file holds what the code and README don't say.

**This repository is public.** Keep keys, server addresses, email addresses, Apple team ids and backup files out of it, including this file.

## Working here

- Plain JavaScript with no framework. Text from people must never become HTML: build elements with `h()` in `extension/src/panel.js`.
- Extensions and servers update at different times. A new extension must still work with older servers, and the other way round. Comments in the code mark the places that handle this.
- Run `npm test` before calling a change finished, and `npm run lint:firefox` if the extension changed.
- The panel tests cover Chrome only. Firefox, Safari and Android need checking by hand.
- Add anything a person would notice to "Unreleased" in `CHANGELOG.md`, in the same commit.
- Write messages, documentation and commit messages in plain language.

## Release checklist

1. `npm test` and `npm run lint:firefox` pass.
2. Set the new number in `extension/version.json`. In `CHANGELOG.md`, rename "Unreleased" to that number and date.
3. Run `npm run build`, and `npm run build:safari` on a Mac.
4. Try the new build by hand: open the panel, save a page, open a link, post a comment.
   - [ ] Chrome
   - [ ] Firefox
   - [ ] Safari
   - [ ] Firefox for Android (emulator or phone)
5. Commit as "Release x.y.z: what changed". Fix anything found later in a new version, not under the same number.
6. Tag that commit (`git tag -a vx.y.z -m "Release x.y.z"`) and push with `git push origin main vx.y.z`.
7. Zip `dist/chrome` and `dist/firefox` from that commit, with `manifest.json` at the top level, as `dist/groupmarks-<browser>-x.y.z.zip`. Upload them to the stores.
8. If the server changed, run `npm run deploy`.
9. Update "Where things stand" below.

## Where things stand (2026-12-30)

- **Chrome:** 0.1.6 uploaded 2026-12-29, review result not known. Edge users install from the Chrome listing.
- **Firefox:** 0.1.6 uploaded 2026-12-29, with Android included. Review result not known. The panel was tested on the Android emulator, not on a real phone.
- **Safari:** built for local use only. The update notice stays quiet until a GitHub release includes a Safari download, and there are none yet.

## Ideas, not decided

Ask before building any of these.

- Drop the `tabs` permission, which removes Chrome's "read your browsing history" prompt. Cost: an extra toolbar click after switching tabs with the panel open.
- A "How do I get a server?" link on the first screen, pointing to the README.
- Cancel a group's unused invites when someone is removed.

## Which computers these notes cover

Claude's own notes stay on the computer where they were made. This file is the shared copy.

| Computer | Its notes are in this file |
|---|---|
| MacBook Pro (`Mac15,6`) | Yes, 2026-12-30 |
| The other computer, used for the 2026-12-28 commits | **Not yet** |

**Claude, if you're on a computer not marked "Yes":** compare your own notes on GroupMarks with this file and show the user what differs. Ask which is right where they disagree, add what's missing, then update the table. On a Mac, `sysctl -n hw.model` shows the model.
