// Safari extensions must ship inside a Mac app. Wraps dist/safari in one: dist/GroupMarks.app.
// Set GROUPMARKS_TEAM to an Apple developer team id to sign it. Otherwise it is signed for
// local use only, and Safari needs "Allow unsigned extensions".
import { execFileSync } from "node:child_process";
import { existsSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const team = process.env.GROUPMARKS_TEAM;
const work = "dist/safari-build";
const app = "dist/GroupMarks.app";
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "inherit", "inherit"] });

rmSync(work, { recursive: true, force: true });
run("xcrun", [
  "safari-web-extension-packager", "dist/safari",
  "--project-location", work,
  "--app-name", "GroupMarks",
  "--bundle-identifier", "local.groupmarks.GroupMarks",
  "--macos-only", "--swift", "--copy-resources", "--no-open", "--no-prompt", "--force",
]);
const project = [`${work}/GroupMarks/GroupMarks.xcodeproj`, `${work}/GroupMarks.xcodeproj`].find(existsSync);
run("xcodebuild", [
  "-quiet", "-project", project, "-scheme", "GroupMarks", "-configuration", "Release",
  "-derivedDataPath", `${work}/derived`,
  ...(team
    ? ["-allowProvisioningUpdates", "CODE_SIGN_STYLE=Automatic", `DEVELOPMENT_TEAM=${team}`]
    : ["CODE_SIGN_IDENTITY=-", "CODE_SIGN_STYLE=Manual", "DEVELOPMENT_TEAM="]),
  "build",
]);
// Xcode registers the app where it was built. Safari would keep looking there after the move,
// and fail to find the extension's files, so register the final location instead.
const built = resolve(work, "derived/Build/Products/Release/GroupMarks.app");
const lsregister =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
run(lsregister, ["-u", built]);
rmSync(app, { recursive: true, force: true });
renameSync(built, app);
run(lsregister, ["-f", resolve(app)]);
run("pluginkit", ["-a", resolve(app, "Contents/PlugIns/GroupMarks Extension.appex")]);
rmSync(work, { recursive: true, force: true }); // A second copy of the app would confuse Safari.
console.log(`Built ${app}`);
