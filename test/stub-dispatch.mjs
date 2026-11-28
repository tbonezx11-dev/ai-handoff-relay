// Stand-in for dispatch.mjs in test/events.mjs: records each wake-up in $STUB_LOG and does nothing else.
import { appendFileSync } from "node:fs";
appendFileSync(process.env.STUB_LOG, `${new Date().toISOString()} ${process.argv.slice(2).join(" ")}\n`);
console.log("stub dispatch ran");
