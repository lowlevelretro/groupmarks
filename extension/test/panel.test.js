// Uses the built extension in a real Chrome, against the real Worker and a throwaway database.
// Two browsers stand in for two people. The tests are one story, so they run in order.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import puppeteer from "puppeteer";

const PORT = 8798; // Not the server tests' port, so both can run at once.
const SERVER = `localhost:${PORT}`;
const state = mkdtempSync(join(tmpdir(), "groupmarks-panel-test-"));
const common = ["--config", "server/wrangler.jsonc", "--persist-to", state];
const wrangler = "node_modules/.bin/wrangler";
const adminCode = randomBytes(16).toString("hex");

let server, site, siteUrl, ann, bob, invite;

// Opens a browser with the extension, and its panel in a tab.
async function person() {
  const browser = await puppeteer.launch({ pipe: true, enableExtensions: [resolve("dist/chrome")] });
  try {
    const worker = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().endsWith("/src/background.js"));
    const panel = await browser.newPage();
    panel.setDefaultTimeout(10_000);
    const errors = [];
    panel.on("pageerror", (error) => errors.push(error.message));
    await panel.goto(new URL("/src/panel.html", worker.url()).href);
    return { browser, panel, errors };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

// Locators try again if the panel redraws itself just as they click.
const click = (panel, name) => panel.locator(`::-p-aria([name="${name}"][role="button"])`).click();
const see = (panel, text) =>
  panel.waitForFunction((t) => document.body.innerText.includes(t), {}, text).catch(async () => {
    const shown = await panel.evaluate(() => document.body.innerText);
    assert.fail(`Expected to see "${text}", but the panel shows:\n${shown}`);
  });

// Fills in and sends the form under a heading, the way each part of the first screen works.
async function sendForm(panel, heading, values) {
  await see(panel, heading);
  const form = await panel.evaluateHandle(
    (text) => [...document.querySelectorAll("form")].find((f) => f.querySelector("h2")?.textContent === text),
    heading,
  );
  for (const [label, value] of Object.entries(values)) {
    const input = await form.$(`[aria-label="${label}"]`);
    await input.evaluate((el) => (el.value = ""));
    await input.type(value);
  }
  await (await form.$("button[type=submit], button:not([type])")).click();
}

before(async () => {
  execFileSync(wrangler, ["d1", "migrations", "apply", "groupmarks", "--local", ...common], {
    env: { ...process.env, CI: "1" },
  });
  // What "npm run admin" stores: only the code's hash, and when it runs out.
  const hash = createHash("sha256").update(adminCode).digest("hex");
  execFileSync(wrangler, ["d1", "execute", "groupmarks", "--local", ...common,
    "--command", `INSERT INTO admin_codes VALUES ('${hash}', ${Date.now() + 3_600_000})`]);
  // Any free inspector port, because two servers starting together can pick the same one and fail.
  server = spawn(wrangler, ["dev", "--port", String(PORT), "--inspector-port", "0", ...common], { stdio: "ignore" });
  site = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<title>A page worth sharing</title><p>Hello</p>");
  });
  await new Promise((done) => site.listen(0, "127.0.0.1", done));
  siteUrl = `http://127.0.0.1:${site.address().port}/article`;
  for (let i = 0; ; i++) {
    try {
      await fetch(`http://${SERVER}/api/info`);
      break;
    } catch {
      if (i > 100) throw new Error("wrangler dev did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  ann = await person();
  bob = await person();
});

after(async () => {
  await Promise.all([ann?.browser.close(), bob?.browser.close()]);
  site?.close();
  if (server) {
    const exited = new Promise((r) => server.once("exit", r));
    server.kill();
    await exited;
  }
  rmSync(state, { recursive: true, force: true });
});

test("the first screen links to the guide for setting up a server", async () => {
  await see(ann.panel, "How do I get a server?");
  const [page, heading] = (await ann.panel.$eval(".help a", (a) => a.href)).split("#");
  assert.equal(page, "https://github.com/lowlevelretro/groupmarks");
  const headings = readFileSync("README.md", "utf8").match(/^#+ .+$/gm);
  assert.ok(headings.some((h) => h.replace(/^#+ /, "").toLowerCase().replaceAll(" ", "-") === heading));
});

test("a wrong server address is explained", async () => {
  await sendForm(ann.panel, "Connect to a server", { "Server address": `localhost:${PORT + 1000}`, "Your name": "Ann" });
  await see(ann.panel, "Couldn't find a GroupMarks server");
});

test("a closed server asks for an invite, and lets its admin in with a code", async () => {
  const address = { "Server address": SERVER, "Your name": "Ann" };
  await sendForm(ann.panel, "Connect to a server", address);
  await see(ann.panel, "This server is closed");
  const code = await ann.panel.$('[aria-label="Admin code"]');
  await code.type(adminCode);
  await click(ann.panel, "Connect");
  await see(ann.panel, "You're not in a group yet.");
});

test("starting a group and inviting someone", async () => {
  await sendForm(ann.panel, "Start a group", { "Group name": "Team" });
  await see(ann.panel, "Save this page to");
  await click(ann.panel, "Settings");
  await see(ann.panel, "You are Ann, admin");
  await click(ann.panel, "Invite someone");
  await see(ann.panel, "Works for one person");
  invite = await ann.panel.$eval("code", (el) => el.textContent);
  await click(ann.panel, "Done");
  await see(ann.panel, "Save this page to");
});

test("joining with an invite", async () => {
  await sendForm(bob.panel, "I have an invite", { Invite: invite, "Your name": "Bob" });
  await see(bob.panel, "Save this page to");
  assert.equal(await bob.panel.$eval('select[aria-label="Group"] option:checked', (o) => o.textContent), "Team");
});

test("saving the open page fills in its title and address", async () => {
  const tab = await ann.browser.newPage();
  await tab.goto(siteUrl);
  await tab.bringToFront();
  // The panel normally sits beside the page. Here it's another tab, so it's pressed from the background.
  await ann.panel.evaluate(() =>
    [...document.querySelectorAll("button")].find((b) => b.textContent.startsWith("Save this page to")).click());
  await ann.panel.waitForFunction(() => document.querySelector('[aria-label="Link"]'), { polling: 100 });
  assert.equal(await ann.panel.$eval('[aria-label="Link"]', (el) => el.value), siteUrl);
  assert.equal(await ann.panel.$eval('[aria-label="Title"]', (el) => el.value), "A page worth sharing");
  await tab.close();
  await ann.panel.bringToFront();
  await (await ann.panel.$('[aria-label="Note (optional)"]')).type("Read the end");
  await click(ann.panel, "Save");
  await see(ann.panel, "by Ann, 127.0.0.1");
});

test("someone else sees the link as new, opens it, and comments", async () => {
  await bob.panel.reload();
  await see(bob.panel, "A page worth sharing");
  assert.ok(await bob.panel.$("li .new"), "the link should be marked New");

  const opened = bob.browser.waitForTarget((t) => t.url() === siteUrl);
  await bob.panel.locator("li a.title").click();
  await (await (await opened).page()).close();
  await bob.panel.bringToFront();
  await bob.panel.waitForFunction(() => !document.querySelector("li .new"));

  await bob.panel.locator('li [title="Details and comments"]').click();
  await see(bob.panel, "Read the end");
  await (await bob.panel.waitForSelector('[aria-label="Write a comment"]')).type("Good <b>find</b>");
  await click(bob.panel, "Post");
  await see(bob.panel, "Comments (1)");
  await click(bob.panel, "Close");

  // After a reload the answer comes from the server, so this checks it was told about the opening.
  await bob.panel.reload();
  await see(bob.panel, "A page worth sharing");
  assert.equal(await bob.panel.$("li .new"), null, "the link should stay opened");
});

test("the comment reaches the first person as plain text", async () => {
  await ann.panel.reload();
  await see(ann.panel, "💬 1");
  await ann.panel.locator('li [title="Details and comments"]').click();
  await see(ann.panel, "Good <b>find</b>");
  await click(ann.panel, "Close");
});

test("archiving hides a link for one person, and can be undone", async () => {
  await bob.panel.locator('li [aria-label="Archive, for you only"]').click();
  await see(bob.panel, "Archived: A page worth sharing");
  await click(bob.panel, "Undo");
  await see(bob.panel, "by Ann, 127.0.0.1");
});

test("nothing failed silently in either panel", () => {
  assert.deepEqual([...ann.errors, ...bob.errors], []);
});
