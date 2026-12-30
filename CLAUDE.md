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
- Keep `web-ext`, even though `npm audit` flags it. Every warning comes from the HTML and CSS parsers it uses, which only ever read our own build during `npm run lint:firefox`. Firefox review takes days, so catching problems locally first is worth it. Update `web-ext` once a release with fixed parsers is out.

## Where changes go

- Changes collect on the `next-release` branch until the next release. Commit there, not to `main`. Pushing `next-release` is fine.
- Don't merge into `main` or change the version number until the user says to release.
- The exception is this file: commit changes to it on `main`, then bring `next-release` up to date (`git switch next-release && git merge main`). That way every computer sees the notes straight away, whichever branch it's on.

## Release checklist

1. On `next-release`, `npm test` and `npm run lint:firefox` pass. Then merge it into `main` (`git switch main && git merge next-release`) and do the rest on `main`.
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
10. Bring `next-release` up to date for the next round: `git switch next-release && git merge --ff-only main && git push`.

## Testing on Android

Firefox for Android in an Android emulator works for the checklist's Android step.

1. Run `npm run dev` and `npm run build` as usual.
2. Run `adb reverse tcp:8787 tcp:8787` so that `localhost:8787` on the phone reaches the dev server. Plain `http://` is only allowed for `localhost`, so the emulator's usual `10.0.2.2` address is refused. The forwarding stops when the emulator closes.
3. In Firefox on the phone, open Settings, then About Firefox, and tap the logo 5 times. Back in Settings, turn on "Remote debugging via USB". This only needs doing once.
4. Run `npx web-ext run --target=firefox-android --android-device=emulator-5554 --firefox-apk=org.mozilla.firefox --source-dir dist/firefox`.
5. On a web page, open the panel from ⋮, then Extensions, then GroupMarks.

Firefox for Android has no way to put an extension's button on the toolbar or in the address bar. That was tried on Firefox 162: a `page_action` added nothing, and the "Expanded" toolbar layout only offers Firefox's own buttons. The menu is the only way in.

On the Linux laptop, the Android SDK, emulator and Java are in `~/Android`, and the virtual phone is called `groupmarks-test`.

## Where things stand (2026-12-30)

- **Chrome:** 0.1.6 uploaded 2026-12-29, review result not known. Edge users install from the Chrome listing.
- **Firefox:** 0.1.6 uploaded 2026-12-29, with Android included. Review result not known. The panel was tested on the Android emulator, not on a real phone.
- **Safari:** built for local use only. The update notice stays quiet until a GitHub release includes a Safari download, and there are none yet.

## Decided

- Keep the `tabs` permission, even though Chrome warns about "browsing history" for it. Without it, saving a page after switching tabs with the panel open would take an extra click. (2026-12-30)
- Removing someone from a group doesn't cancel its unused invites. They expire after 48 hours instead, which is simpler. (2026-12-30)

## Ideas, not decided

Ask before building.

- Safari on iPhone. Needs a Mac: `scripts/build-safari.js` builds only the Mac app (`--macos-only`) and would need to build an iOS one too. Check the fixed 380px popup width on small iPhones, and hide the GitHub update notice, since App Store installs update themselves. Sharing it needs the paid Apple developer account.

## Which computers these notes cover

Claude's own notes stay on the computer where they were made. This file is the shared copy.

| Computer | Its notes are in this file |
|---|---|
| MacBook Pro (`Mac15,6`) | Yes, 2026-12-30 |
| Linux laptop (Framework Laptop 13, Ubuntu) | Yes, 2026-12-30 |

**Claude, if you're on a computer not marked "Yes":** compare your own notes on GroupMarks with this file and show the user what differs. Ask which is right where they disagree, add what's missing, then update the table. On a Mac, `sysctl -n hw.model` shows the model.
