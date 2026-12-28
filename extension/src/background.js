import { api, ext, getAccounts, setBadge } from "./api.js";

const ALARM = "check-unread";

async function checkUnread() {
  const accounts = await getAccounts();
  const results = await Promise.allSettled(accounts.map(({ server }) => api(server, "GET", "/overview")));
  const overviews = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
  const needsKey = results.some((r) => r.reason?.code === "key_changed");
  // If no server could be reached, keep the last badge and try again at the next alarm.
  if (overviews.length || needsKey) await setBadge(overviews, needsKey);
}

if (ext.sidePanel) {
  ext.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
} else if (ext.sidebarAction) {
  ext.action.onClicked.addListener(() => ext.sidebarAction.toggle());
} else if (!ext.runtime.getManifest().action.default_popup) {
  // Firefox for Android has no sidebar, so the panel opens as a popup, which fills the screen.
  // Safari doesn't need this: it opens the popup named in its manifest.
  ext.action.setPopup({ popup: "src/panel.html" });
  // If the tap itself woke this page, the popup wasn't set yet and the tap arrives here instead.
  ext.action.onClicked.addListener(() => ext.action.openPopup?.());
  // Wakes this page when the browser starts, so the popup is set before the first tap.
  ext.runtime.onStartup.addListener(() => {});
}

// Sent when someone opens a link. The panel can't do this itself, because Safari closes the
// popup, and any request it had started, as soon as the new tab appears.
ext.runtime.onMessage.addListener((message, _sender, respond) => {
  if (!Number.isInteger(message?.opened)) return;
  api(message.server, "POST", `/bookmarks/${message.opened}/open`).then(
    () => respond(true),
    () => respond(false),
  );
  return true; // Keeps the background page alive until the request finishes.
});

ext.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) return checkUnread();
});

ext.alarms.get(ALARM).then((alarm) => {
  if (!alarm) ext.alarms.create(ALARM, { periodInMinutes: 5 });
});
checkUnread();
