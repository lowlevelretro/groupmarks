// Makes a one-time code that turns whoever enters it into an admin of your server.
//   npm run admin
import { parseArgs } from "node:util";
import { connect, createAdminCode } from "./server.js";

const { local } = parseArgs({ options: { local: { type: "boolean" } } }).values;
createAdminCode(connect(local));
