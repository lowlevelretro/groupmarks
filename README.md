# GroupMarks

> [!WARNING]
> - This project was written with AI.
> - It has not been independently reviewed, including for security.
> - Use it at your own risk, and don't store anything sensitive in it.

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

  Signing the app with an Apple developer team should avoid step 2: `GROUPMARKS_TEAM=<team id> npm run build:safari`. To give the app to other people, it also needs a paid Apple developer account.

After changing the code, rebuild and reload the extension in each browser.

The extension has no server built in. Under "Connect to a server", enter `localhost:8787`. A new server is closed, so it says you need an invite. As the first person in, enter an admin code instead: run `npm run admin -- --local` to make one.

Click the GroupMarks toolbar button to open the panel (a popup in Safari). Using two browsers gives you two people to test with.

`npm test` runs all the tests: the server's, and the extension's panel in a real Chrome. `npm run test:server` and `npm run test:extension` run one set. If the panel tests can't find a browser, run `npx puppeteer browsers install chrome` once. `npm run lint:firefox` checks the Firefox build.

[CHANGELOG.md](CHANGELOG.md) lists what changed in each version.

## Run your own server

The server runs on Cloudflare's free plan. One person in the group sets it up. Everyone else only needs the extension and an invite.

**You need**

- A free [Cloudflare account](https://dash.cloudflare.com/sign-up). You don't need a website or domain.
- [Node.js](https://nodejs.org) 22 or later.
- A copy of this project. On its GitHub page, choose Code, then Download ZIP, and unzip it.

**Set it up**

1. Open a terminal in the project folder (the one containing this README) and install the tools:

   ```sh
   npm install
   ```

2. Sign in to Cloudflare. This opens your browser, where you approve access:

   ```sh
   npx wrangler login
   ```

3. Put the server online:

   ```sh
   npm run deploy
   ```

   This creates the database, sets it up and publishes the server. If it's your first time using Workers, Cloudflare asks you to choose a name for your `workers.dev` address.

   At the end it shows your address, such as `https://groupmarks.yourname.workers.dev`, and a one-time **admin code**. Keep the code for step 5.

4. Check it by opening that address in a browser with `/api/info` on the end. You should see `{"app":"groupmarks"}`. A new address can take a few minutes to work.

5. In the extension (version 0.1.5 or later), under "Connect to a server", enter your address and pick a name. New servers are closed, so it asks for the admin code from step 3, which also makes you the admin. The code works once, within 24 hours. If it runs out, `npm run admin` makes a new one.

6. Create a group, then choose Settings, "Invite someone". Invites include your server's address, so nobody else has to type it.

**Use your own domain (optional)**

If Cloudflare already manages your domain, pick a subdomain that isn't in use and run this in step 3 instead:

```sh
npm run deploy -- --domain marks.example.com
```

It runs alongside any sites you already have on that domain. Choose the address before you invite people, because they would have to enter a new one in Settings if it changed.

**Choose who can join**

In Settings, choose "Manage server", then "Who can join":

- **Closed:** people need an invite to join. New servers start this way.
- **Open:** anyone who knows the server's address can join and start their own groups.

Either way, people see only the groups they've been invited to, and changing it doesn't affect anyone who has already joined. On a closed server, anyone who has joined can still start a group and invite others to it. Joining a closed server needs version 0.1.5 or later of the extension.

Servers set up before this setting existed stay open until you close them.

**Manage it**

Admins have a "Manage server" link in Settings, under the server's name. It shows who has joined, when they were last active and how much they've added, and every group and list. You can delete any of them, make other people admins, and download a backup. It doesn't show you the links and comments in other people's groups.

If you lose your key, run `npm run admin` for a new code, then connect again under a new name. If the server is open, enter the code in Settings, under "I have an admin code".

**Back it up**

Use "Download backup" under "Manage server", or run:

```sh
npm run backup
```

This saves everything to a file in the project folder. The file contains everyone's links and comments, so keep it somewhere private.

**Restore a backup, or move to another server**

Restoring only works on a new, empty server, so it can't overwrite anything. Before anyone connects to the new server, run:

```sh
npm run restore -- groupmarks-backup-2026-12-23.json
```

Use your own file's name. Everyone's keys keep working, and admins stay admins. If the address changed, each person opens Settings, then "Your account here" under the server's name, and enters the new one with "This server has moved". Invites that nobody had used need sending again.

To undo a recent mistake on the same server, Cloudflare can also turn the database back to an earlier time. See [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/).

**Update it later**

Get the latest copy of the project and run `npm install` and `npm run deploy` again. Your data is kept. If you downloaded a new ZIP and use your own domain, add `--domain` again.

**If something goes wrong**

`npm run deploy` can be run again safely after any failure.

- **"Sign in to Cloudflare first":** repeat step 2.
- **More than one Cloudflare account:** set `CLOUDFLARE_ACCOUNT_ID` to the one you want, then run step 3 again. The id is in the Cloudflare dashboard's address bar.
- **"Couldn't find a GroupMarks server" in the extension:** check the address with step 4.

## Use more than one server

You can be in groups on several servers at once, such as your own and a friend's. Paste an invite from any server, or choose "Add a server" in Settings. The group menu shows which server each group is on.

You have a separate account on each server, with its own name and recovery key, so no server ever sees the key you use on another. Save the recovery key for each one. If a server is down, your groups on the others keep working.

## How access works

- The extension generates a random key. The server stores only its SHA-256 hash.
- Only a group's owner can invite. Each invite code works once and expires after 48 hours.
- A lost key can't be recovered. Copy it from Settings and keep it somewhere safe.
- If a key leaks, "Replace my key" in Settings retires it at once. Your other browsers then need the new recovery key. Whoever has the leaked key can do this too, so act quickly.
- "Delete my account" in Settings removes a person's links and comments everywhere, the lists they created, and the groups they own. Lists made before this was added count as the group owner's.
- On an open server, anyone who knows the address can join and start their own group. On a closed one, joining needs an invite. Either way, people can see only the groups they belong to.
- The server's admins can see everyone's name and activity, and delete accounts, groups and lists. Admin rights need a code that only someone with the server's Cloudflare account can make.
- Whoever runs the server can read the bookmarks and comments, which aren't end-to-end encrypted.

## License

[MIT](LICENSE)
