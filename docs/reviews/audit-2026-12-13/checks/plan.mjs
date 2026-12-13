// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs plan
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(fs.mkdtempSync(".tmp/audit-2026-12-13/schedule-"));
process.env.DSH_HOME = root;
process.env.USERPROFILE = root;
process.env.HOME = root;
const { DEFAULT_CONFIG, writeDay } = await import("./dsh-plugins/dsh-daily-schedule/lib/store.js"), { injectionText } = await import("./dsh-plugins/dsh-daily-schedule/lib/inject.js");
const cfg = { ...DEFAULT_CONFIG, characterName: "合成", useHerWorld: false, useHerCards: false, imageStudio: false, inject: { ...DEFAULT_CONFIG.inject, voiceOn: false } };
writeDay({ date: "2026-12-08", items: [{ start: "08:00", end: "09:00", activity: "去蓝星公园拍照" }, { start: "09:00", end: "12:00", activity: "洗照片" }] });
console.log(injectionText(cfg, /* @__PURE__ */ new Date("2026-12-08T10:00:00+08:00")).split("\n").filter((l) => l.includes("蓝星") || l.includes("洗照片")));
