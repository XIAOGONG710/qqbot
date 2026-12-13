// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs journal
import { World, memoryJournal, fileJournal } from "./packages/world/src/index.ts";
import { fileWriterGate } from "./packages/world/src/store/writer-gate.ts";
import { testConfig, testWeather, shanghai } from "./packages/world/test/helpers.ts";
import fs from "node:fs";
const config = testConfig(), t = shanghai("2026-12-08", "08:00"), h = 36e5, log = console.log;
const j = memoryJournal(), w = new World({ config, journal: j });
await w.advance(t);
let get = async () => (await w.replay(t, t, t)).map((e2) => [e2.rule, e2.status]);
let e = (await w.replay(t, t, t))[0];
log("before", await get());
await w.markSeen([e.id], t + h);
log("future told", await get());
await w.observe({ at: t + 6e4, place: "宿舍", asleep: true });
log("future receipt", await get());
const d = fs.mkdtempSync(".tmp/audit-2026-12-13/world-") + "/", a = d + "A.jsonl", b = d + "B.jsonl", ga = fileWriterGate(a), gb = fileWriterGate(b), ja = fileJournal(a, ga, { shards: true, zone: config.zone }), jb = fileJournal(b, gb, { shards: true, zone: config.zone });
await ga.exclusive(() => ja.append({ type: "tick", at: t }));
log("B sees A?", await jb.readAll());
log("A as single", await fileJournal(a).readAll());
const ga2 = fileWriterGate(a);
await ga.exclusive(async () => {
  log("A held", Boolean(ga.held()));
  ga2.close();
  log("after other.close", ga.held());
  try {
    ga.assertHeld();
  } catch (e2) {
    log(e2.name);
  }
});
const base = memoryJournal(), j2 = { ...base, async append(r) {
  if (!this.failed && r.type === "tick") {
    this.failed = true;
    throw Error("crash");
  }
  return base.append(r);
} };
const w2 = new World({ journal: j2, config, weather: { name: "fake", fetch: async (at) => testWeather({ observedAt: at, precipMm: 2 }) } });
await w2.advance(t).catch((e2) => log(e2.message));
await w2.advance(t);
let recap = await w2.past(t, t);
log("retry", (await base.readAll()).map((x) => x.type), recap.precipSumMm);
