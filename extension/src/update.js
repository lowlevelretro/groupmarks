// Tells people when there's a newer version to download. Only Safari needs this: the Chrome and
// Firefox stores update the extension themselves, so nothing here runs in those browsers.
import { ext } from "./api.js";

const REPO = "lowlevelretro/groupmarks";
const DAY = 24 * 60 * 60 * 1000;
export const DOWNLOAD_PAGE = `https://github.com/${REPO}/releases/latest`;

export function isNewer(candidate, current) {
  const [a, b] = [candidate, current].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

// Returns the newer version's number, or undefined. Asks GitHub at most once a day.
export async function findUpdate() {
  let { updateCheck } = await ext.storage.local.get("updateCheck");
  if (!updateCheck || Date.now() - updateCheck.at > DAY) {
    updateCheck = { at: Date.now(), latest: await latestVersion() };
    await ext.storage.local.set({ updateCheck });
  }
  const { latest } = updateCheck;
  return latest && isNewer(latest, ext.runtime.getManifest().version) ? latest : undefined;
}

// Only counts a release that includes a Safari download, so nobody is sent to an empty page.
async function latestVersion() {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`);
    if (!res.ok) return null;
    const { tag_name: tag, assets } = await res.json();
    const version = /^v?(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
    return version && assets.some((a) => /safari/i.test(a.name)) ? version : null;
  } catch {
    return null; // Offline, or GitHub is unavailable. Tomorrow's check will do.
  }
}
