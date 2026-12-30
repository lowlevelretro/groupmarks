# Changelog

What changed in each version of GroupMarks, newest first. Each version has a matching git tag, such as `v0.1.6`.

## Unreleased

### Added
- A "How do I get a server?" link on the first screen, to the setup guide.

### Changed
- Invites expire after 48 hours instead of 7 days, once the server is updated. Invites already made keep their 7 days.
- Invites show the time they expire, not just the date.

### Development
- Added tests that use the extension's panel in a real Chrome.

## 0.1.6 (2026-12-29)

### Added
- Firefox for Android: the toolbar button opens the panel as a popup.

### Changed
- The message on a closed server says where the admin code comes from.

### Fixed
- `npm run backup` works on a server that hasn't been updated yet.

## 0.1.5 (2026-12-27)

### Added
- Admins choose whether a server is open to anyone or closed to people without an invite.

### Changed
- New servers start closed, and their first person gets in with an admin code. Servers that people already use stay open.
- Each server a person tries to join gets its own key.

Joining a closed server needs this version of the extension or later.

## 0.1.4 (2026-12-23)

### Added
- Use several servers at once, with a separate account and key on each.

### Changed
- Settings has a box for each group, and lists servers separately.
- Deleting a group or list asks you to type its name first.

## 0.1.3 (2026-12-23)

### Added
- Server admins, with a "Manage server" page for people, groups and lists.
- Backup and restore, from the panel or with `npm run backup` and `npm run restore`.

### Changed
- Lists are sorted by name.

## 0.1.2 (2026-12-23)

### Added
- "New" tags on links you haven't opened, with counts for each list and group.
- Older links load as you scroll.
- Rename groups, lists and yourself.
- A notice in Safari when a newer version can be downloaded.

## 0.1.1 (2026-12-23)

### Added
- Delete your account and everything you added.
- A privacy policy.

## 0.1.0 (2026-12-22)

First version: groups, one-time invites, lists, comments, thumbs up, unread counts and a personal archive, on a server you run yourself. For Chrome, Edge, Firefox and Safari.
