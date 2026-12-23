import { api, ext, getAccount, setAlertBadge, setBadge } from "./api.js";

const ALARM = "check-unread";

async function checkUnread() {
  const { server, key } = await getAccount();
  if (!server || !key) return;
  try {
    await setBadge(await api("GET", "/overview"));
  } catch (error) {
    if (error.code === "key_changed") await setAlertBadge();
    // Offline or server down: keep the last badge and try again at the next alarm.
  }
}

if (ext.sidePanel) {
  ext.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
} else if (ext.sidebarAction) {
  ext.action.onClicked.addListener(() => ext.sidebarAction.toggle());
} // Safari opens the popup named in its manifest.

// Sent when someone opens a link. The panel can't do this itself, because Safari closes the
// popup, and any request it had started, as soon as the new tab appears.
ext.runtime.onMessage.addListener((message, _sender, respond) => {
  if (!Number.isInteger(message?.opened)) return;
  api("POST", `/bookmarks/${message.opened}/open`).then(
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
