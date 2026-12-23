# GroupMarks

Bookmarks shared with a group, showing who added each one, with comments. They stay separate from your browser's own bookmarks.

- `extension/`: the browser extension (Chrome, Edge, Firefox, Safari), plain JavaScript
- `server/`: a Cloudflare Worker with a D1 (SQLite) database

## Try it locally

```sh
npm install
npm run dev      # server on http://localhost:8787, leave it running
npm run build    # writes dist/chrome, dist/firefox and dist/safari
npm run build:safari   # also wraps dist/safari in dist/GroupMarks.app (needs Xcode)
```

- **Chrome:** open `chrome://extensions`, turn on Developer mode, choose "Load unpacked", pick `dist/chrome`. Edge is the same at `edge://extensions`.
- **Firefox (142 or later):** open `about:debugging#/runtime/this-firefox`, choose "Load Temporary Add-on", pick `dist/firefox/manifest.json`. Firefox removes it when it closes.

- **Safari (17.5 or later):**
  1. In Safari's Settings, under Advanced, turn on "Show features for web developers".
  2. In the Developer tab, turn on "Allow unsigned extensions". Safari resets this each time it quits.
  3. Open `dist/GroupMarks.app` once, then turn on GroupMarks in Safari's Settings, under Extensions.

  Signing the app with an Apple developer team should avoid step 2: `GROUPMARKS_TEAM=<team id> npm run build:safari` (not tried yet). To give the app to other people, it also needs a paid Apple developer account.

After changing the code, rebuild and reload the extension in each browser.

Click the GroupMarks toolbar button to open the panel (a popup in Safari). Using two browsers gives you two people to test with.

`npm test` runs the server tests. `npm run lint:firefox` checks the Firefox build.

## Put it online

```sh
npx wrangler login
npx wrangler d1 create groupmarks   # paste the id into server/wrangler.jsonc
npm run deploy                      # prints the server address
GROUPMARKS_SERVER=https://<that address> npm run build
```

Then share `dist/chrome` and `dist/firefox`, or submit them to the browser stores. Permanent installs in Firefox need Mozilla's signature.

## How access works

- The extension generates a random key. The server stores only its SHA-256 hash.
- Only a group's owner can invite. Each invite code works once and expires after 7 days.
- A lost key can't be recovered. Copy it from Settings.
- Anyone who can reach the server can register and start their own group, but can see only the groups they belong to.
- Whoever runs the server can read the bookmarks and comments, which aren't end-to-end encrypted.
