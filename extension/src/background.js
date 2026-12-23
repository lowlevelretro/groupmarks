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

ext.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) return checkUnread();
});

ext.alarms.get(ALARM).then((alarm) => {
  if (!alarm) ext.alarms.create(ALARM, { periodInMinutes: 5 });
});
checkUnread();
