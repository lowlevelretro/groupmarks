// Copies extension/ into dist/chrome (also for Edge), dist/firefox and dist/safari with the right manifest.
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("extension/version.json", "utf8"));
const icons = { 16: "icons/16.png", 48: "icons/48.png", 128: "icons/128.png" };

const base = {
  manifest_version: 3,
  name: "GroupMarks",
  version,
  description: "Bookmarks shared with your group, with comments. Separate from your own bookmarks.",
  icons,
  // "tabs" reads the current page's title and address when you save it.
  permissions: ["storage", "alarms", "tabs"],
  action: { default_title: "GroupMarks", default_icon: icons },
  // No host permissions: the server allows any origin, and people choose their own server.
  // Set explicitly because Firefox's default would upgrade the local http server to https.
  content_security_policy: { extension_pages: "script-src 'self'; object-src 'none'" },
};

const manifests = {
  chrome: {
    ...base,
    minimum_chrome_version: "123",
    permissions: [...base.permissions, "sidePanel"],
    background: { service_worker: "src/background.js", type: "module" },
    side_panel: { default_path: "src/panel.html" },
  },
  firefox: {
    ...base,
    background: { scripts: ["src/background.js"], type: "module" },
    sidebar_action: {
      default_title: "GroupMarks",
      default_panel: "src/panel.html",
      default_icon: icons,
      open_at_install: false,
    },
    browser_specific_settings: {
      gecko: {
        id: "groupmarks@groupmarks.local",
        strict_min_version: "142.0",
        data_collection_permissions: {
          required: ["bookmarksInfo", "personalCommunications", "personallyIdentifyingInfo", "authenticationInfo"],
        },
      },
      // Lists the add-on for Firefox for Android too. Without this the store offers it on desktop only.
      gecko_android: { strict_min_version: "142.0" },
    },
  },
  safari: {
    ...base,
    // Safari gives the page's title and address only for the tab where the button was clicked.
    permissions: [...base.permissions, "activeTab"],
    action: { ...base.action, default_popup: "src/panel.html" },
    background: { scripts: ["src/background.js"], type: "module" },
    browser_specific_settings: { safari: { strict_min_version: "17.5" } },
  },
};

for (const [browser, manifest] of Object.entries(manifests)) {
  const out = `dist/${browser}`;
  rmSync(out, { recursive: true, force: true });
  cpSync("extension/src", `${out}/src`, { recursive: true });
  cpSync("extension/icons", `${out}/icons`, { recursive: true });
  writeFileSync(`${out}/manifest.json`, JSON.stringify(manifest, null, 2));
}
console.log("Built dist/chrome, dist/firefox and dist/safari");
