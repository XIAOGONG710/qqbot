// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs status
import fs from "node:fs";
import { resolve, join } from "node:path";
import { startApp } from "./packages/bot/src/platform/app.ts";
import { parseAppConfig } from "./packages/bot/src/platform/config.ts";
import { ChatHistory } from "./packages/bot/src/memory/history.ts";
import { tracesLine } from "./packages/bot/src/life/traces.ts";
globalThis.fetch = async () => {
  throw Error("network disabled");
};
const root = resolve(fs.mkdtempSync(".tmp/audit-2026-12-13/app-")), dataDir = join(root, "data");
fs.mkdirSync(dataDir);
process.env.USERPROFILE = root;
process.env.HOME = root;
for (const k of Object.keys(process.env)) if (k.startsWith("QQBOT_")) delete process.env[k];
for (const tier of ["boyfriend", "boyfriend-open"]) fs.writeFileSync(join(root, "synthetic-" + tier + ".json"), JSON.stringify({ spec: "chara_card_v2", data: { name: "合成角色" } }));
const conf = (qq = 10001, extra = {}) => parseAppConfig({ llm: { baseUrl: "http://synthetic.invalid", model: "synthetic" }, characterCard: join(root, "synthetic-{tier}.json"), dataDir, contacts: [{ qq, tier: "boyfriend", name: "合成联系人" }], selfDirectedMemory: true, recalls: true, schedule: false, moody: false, speechCheck: false, herDays: false, realWorld: false, proactive: "off", media: false, ...extra }, root, { QQBOT_LLM_API_KEY: "synthetic-key" });
const now = Date.parse("2026-12-08T12:00:00+08:00"), prompts = [], log = console.log, sends = [], key = "紫星合成杯";
const start = (config = conf(), ms = 50, over = {}) => startApp({ repoRoot: root, config, sensitive: { on: () => false, describe: () => "" }, log: () => {
}, transport: { friendHistory: async () => [], sendPrivateText: async (who, msg) => {
  sends.push(who);
  return 900;
} }, pipeline: { now: () => now, settle: { quietMs: ms, maxMs: ms }, generate: async (messages) => {
  prompts.push(messages);
  return "合成回复";
} }, ...over });
const ask = (app, id, text, qq = 10001) => app.receive({ post_type: "message", message_type: "private", sub_type: "friend", self_id: 2e4, user_id: qq, message_id: id, real_seq: String(9e4 + id), time: now / 1e3, raw_message: "", sender: { user_id: qq }, message: [{ type: "text", data: { text } }] });
const recall = (app, id) => app.receiveRecall({ post_type: "notice", notice_type: "friend_recall", self_id: 2e4, user_id: 10001, message_id: id });
const wait = async () => {
  for (let i = 0; i < 100 && !prompts.length; i++) await new Promise((r) => setTimeout(r, 20));
};
const summary = () => log("prompts", prompts.length, "marker hits", prompts.flat().filter((m) => m.content.includes(key)).map((m) => [m.role, m.content.match(/.{0,24}紫星合成杯.{0,24}/)?.[0]]));
import { createHash } from "node:crypto";
const run = async (count) => {
  let time = now - 4 * 36e5;
  const config = conf(10001, { schedule: true, herDays: true, autonomousLife: true, characterCard: resolve("packages/bot/test/fixtures/synthetic-character/st/synthetic-{tier}.json"), dataDir: join(root, "day" + count) });
  const a = start(config, 0, { pipeline: { now: () => time, generate: async () => {
    throw Error("blocked");
  } } });
  const p = join(config.dataDir, "world");
  const read = () => Object.fromEntries(fs.readdirSync(p).filter((f) => fs.statSync(join(p, f)).isFile()).map((f) => [f, fs.readFileSync(join(p, f), "utf8")]));
  const diff = (x2, y2) => Object.keys(y2).filter((k) => x2[k] !== y2[k]).map((k) => [k, x2[k]?.length, y2[k].length]);
  try {
    let prev = read();
    for (let i = 1; i <= count; i++) {
      time = now - 4 * 36e5 + Math.floor(i * 8 * 36e5 / count);
      a.status();
    }
    time = now + 4 * 36e5;
    const before = read();
    a.status();
    const after = read();
    log("n", count, "initial vs prior", diff(prev, before), "status writes", diff(before, after));
    return after;
  } finally {
    await a.stop();
  }
};
const x = await run(0), y = await run(8);
for (let k of Object.keys(x)) if (x[k] !== y[k]) log("different", k, x[k].length, y[k]?.length);
log("events_equal", x["events.json"] === y["events.json"]);
for (let side of [x, y]) {
  let s = JSON.parse(side["state.json"]);
  log("projection", s.at, s.needs.energy, s.money.balance);
}
