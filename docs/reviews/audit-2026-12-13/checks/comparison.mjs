// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs comparison
import { World, memoryJournal, fileJournal } from "./packages/world/src/index.ts";
import { fileWriterGate } from "./packages/world/src/store/writer-gate.ts";
import { testConfig, testWeather, shanghai } from "./packages/world/test/helpers.ts";
import fs from "node:fs";
const config = testConfig(), t = shanghai("2026-12-08", "08:00"), h = 36e5, log = console.log;
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
const dir = fs.mkdtempSync(".tmp/audit-2026-12-13/store-"), f = dir + "/journal.jsonl", g = fileWriterGate(f), db = new DatabaseSync(dir + "/case.db"), j = fileJournal(f, g), cold = fileJournal(f), chunk = 18e5, N = 17520, rec = [];
db.exec("create table entry(seq integer primary key,namespace text not null,at integer not null,kind text not null,body text not null,unique(namespace,at,kind));");
const put = db.prepare("insert into entry(namespace,at,kind,body) values(?,?,?,?)");
function pair(at) {
  return [{ type: "observation", at, weather: testWeather({ observedAt: at }), source: "test" }, { type: "tick", at }];
}
db.exec("begin");
for (let i = N - 1; i >= 0; i--) {
  const at = t - i * chunk;
  for (const r of pair(at)) {
    rec.push(r);
    put.run("A", at, r.type, JSON.stringify(r));
  }
}
db.exec("commit");
fs.writeFileSync(f, rec.map((r) => JSON.stringify(r)).join("\n") + "\n");
const sql = db.prepare("select body from entry where namespace=? and at>=? order by at,kind"), from = t - 48 * h;
const query = () => sql.all("A", from).map((r) => JSON.parse(r.body)), mem = memoryJournal(rec), cmp = await cold.readRange(from);
assert.deepEqual(cmp, query());
assert.deepEqual(cmp, await mem.readRange(from));
log({ records: rec.length, result: cmp.length, bytes: fs.statSync(f).size, sqlBytes: fs.statSync(dir + "/case.db").size });
const measure = async (name, run, n = 15) => {
  await run();
  let times = [];
  for (let i = 0; i < n; i++) {
    let start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  log(name, "median ms", +times[Math.floor(n / 2)].toFixed(3));
};
await measure("single full parse", () => cold.readRange(from));
await g.exclusive(async () => {
  await j.readAll();
  await measure("cached file", () => j.readRange(from));
});
await measure("memory filter", () => mem.readRange(from));
await measure("sqlite 48h", query);
const w = new World({ config, journal: mem }), q = new World({ config, journal: memoryJournal(query()) });
for (let [name, func] of [["now", (x) => x.now(t)], ["candidates", (x) => x.candidates(t)], ["past", (x) => x.past(t - 12 * h, t)]]) {
  assert.deepEqual(await func(w), await func(q));
  await measure("full mem " + name, () => func(w));
  await measure("bounded mem " + name, () => func(q));
}
let next = t + chunk;
try {
  db.exec("begin");
  let r = pair(next)[0];
  put.run("A", next, r.type, JSON.stringify(r));
  throw Error("interrupt");
} catch (e) {
  db.exec("rollback");
  assert.equal(e.message, "interrupt");
}
const count = (ns) => db.prepare("select count(*) as n from entry where namespace=? and at=?").get(ns, next).n;
log("interrupted visible", count("A"));
assert.equal(count("A"), 0);
const commit = (ns) => {
  db.exec("begin");
  try {
    for (let r of pair(next)) put.run(ns, next, r.type, JSON.stringify(r));
    db.exec("commit");
  } catch (e) {
    db.exec("rollback");
    throw e;
  }
};
commit("A");
assert.throws(() => commit("A"), /UNIQUE/);
log("retry,duplicate,A,B", count("A"), count("B"));
assert.equal(count("A"), 2);
assert.equal(count("B"), 0);
db.close();
