// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs desktop
import fs from "node:fs";
import { desktopBlock } from "./packages/bot/src/memory/cross-recent.ts";
import { ingestDesktopRecent, readDesktopLog } from "./packages/bot/src/memory/desktop-log.ts";
import { desktopPromiseTurns, desktopMessages } from "./packages/bot/src/memory/owner-day-view.ts";
const log = console.log, dir = fs.mkdtempSync(".tmp/audit-2026-12-13/desk-"), recentFile = dir + "/recent", logFile = dir + "/log", now = Date.parse("2026-12-08T08:00:00+08:00");
fs.writeFileSync(recentFile, ["A", "B"].map((ownerBank, i) => JSON.stringify({ at: now - 1e4 + i * 4e3, user: "synthetic-" + ownerBank, assistant: "【我答应并记下：看书" + ownerBank + "】", ownerBank })).join("\n"));
log("B direct", desktopBlock(recentFile, now, { ownerBank: "B" }));
log("ingest", ingestDesktopRecent({ recentFile, logFile, now }));
let rows = readDesktopLog(logFile, now);
log("rows", rows.map((r) => [r.ownerBank, r.user]));
log("promise-view", desktopMessages(desktopPromiseTurns(rows)).map((m) => m.content));
