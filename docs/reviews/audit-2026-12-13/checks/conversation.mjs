// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs conversation
import { worldState } from "./packages/bot/src/world/world.ts";
import { loadCharacterCard } from "./packages/bot/src/st/card.ts";
import fs from "node:fs";
import { resolve } from "node:path";
process.env.TZ = "Asia/Shanghai";
const c = loadCharacterCard(resolve("packages/bot/test/fixtures/synthetic-character/st/synthetic-boyfriend.json")), d = fs.mkdtempSync(".tmp/audit-2026-12-13/life-"), now = Date.parse("2026-09-15T22:00:00+08:00");
const state = worldState(c.herWorld, c.schedule, () => {
}, d, () => now), person = { qq: 10001, name: "合成", tier: "boyfriend" }, episode = { id: "ep-" + (now - 108e5), messages: [{ role: "assistant", time: "2026-09-15T19:00:00+08:00", content: "今天没去喂猫，明天再说。" }] };
for (let at of ["2026-09-15T19:01", "2026-09-15T19:00"]) {
  state.record(person, episode, [{ kind: "feed_cat", at }]);
  console.log(at, state.events().map((e) => [e.kind, e.result, e.source]));
}
