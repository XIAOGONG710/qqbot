// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs graph
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const files = execFileSync("git", ["ls-files", "-z", "packages", "apps", "scripts", "dsh-plugins"]).toString().split("\0").filter((f) => /\.(ts|js|mjs|cjs|tsx|py|sh|ps1|kt|vue)$/.test(f)), read = (f) => fs.readFileSync(f, "utf8"), lines = (f) => read(f).split("\n").length, log = console.log, group = (a, k) => Object.entries(Object.groupBy(a, k)), test = (f) => /(\/test[s-]?\/|\.test\.|\/test-|__tests__)/.test(f);
import vm from "node:vm";
import path from "node:path";
import { stripTypeScriptTypes as strip } from "node:module";
const pkg = Object.fromEntries(fs.readdirSync("packages").filter((k) => fs.existsSync("packages/" + k + "/package.json")).map((k) => {
  const p = JSON.parse(read("packages/" + k + "/package.json"));
  return [p.name, { k, ex: p.exports }];
}));
function resolve(f, r) {
  if (r.startsWith(".")) return path.posix.join(path.posix.dirname(f), r);
  let [ns, sub, p] = r.split("/"), u = pkg[ns + "/" + sub];
  if (!u) return "";
  let loc = u.ex?.[p ? "./" + p : "."];
  return typeof loc === "string" ? path.posix.join("packages", u.k, loc) : "";
}
const sources = files.filter((f) => !test(f) && /\.(m?[tj]s|cjs)$/.test(f)), set = new Set(sources), deps = /* @__PURE__ */ new Map(), dep = /* @__PURE__ */ new Map(), raw = /* @__PURE__ */ new Map(), tokens = ["Date.now()", "new Date()", "setInterval(", "setTimeout(", "node:fs", "chatCompletion(", "fetch("], stat = {};
for (const f of sources) {
  const s = f.endsWith(".ts") && !f.endsWith(".d.ts") ? strip(read(f)) : read(f);
  raw.set(f, s);
  let imports = [];
  try {
    imports = new vm.SourceTextModule(s).moduleRequests.map((m) => m.specifier);
  } catch (e) {
    if (f.startsWith("packages/") && !f.endsWith(".d.ts")) log("skip", f);
  }
  const refs = imports.map((r) => resolve(f, r)).filter((r) => set.has(r));
  deps.set(f, new Set(refs));
  for (let r of refs) {
    if (!dep.has(r)) dep.set(r, /* @__PURE__ */ new Set());
    dep.get(r).add(f);
  }
}
const closure = (seeds) => {
  let out = new Set(seeds);
  for (let f of out) for (let r of deps.get(f) || []) out.add(r);
  return out;
};
const bot = "packages/bot/src/", app = bot + "platform/app.ts", koishi = "packages/koishi-plugin-qqbot/src/index.ts", reach = closure([koishi]), bs = sources.filter((f) => f.startsWith(bot)), active = bs.filter((f) => reach.has(f));
log("bot", bs.length, "root static deps", reach.size, active.length, "app deps", deps.get(app).size, "transitive", closure([app]).size);
log("reached", group([...reach], (f) => f.split("/").slice(0, 2).join("/")).map(([k, a]) => [k, a.length]));
for (const t of tokens) {
  const a = active.map((f) => raw.get(f).split(t).length - 1).filter(Boolean);
  log(t, a.length, a.reduce((a2, b) => a2 + b, 0));
}
log("hot", [...dep].sort((a, b) => b[1].size - a[1].size).slice(0, 12).map(([k, a]) => [k, a.size]));
const units = (f) => f.startsWith(bot) ? f.slice(bot.length).split("/")[0] : f.split("/")[1];
let remaining = new Set(active);
while (remaining.size) {
  let f = remaining.values().next().value;
  let q = closure([f]);
  let back = /* @__PURE__ */ new Set([f]);
  for (const r of back) for (const x of dep.get(r) || []) back.add(x);
  let c = [...q].filter((g) => back.has(g));
  if (c.length >= 2) log("cycle", c);
  for (let g of c) remaining.delete(g);
}
for (const [dir, a] of group(sources, (f) => f.split("/").slice(0, 2).join("/"))) {
  if (!dir.startsWith("packages/") && !dir.startsWith("dsh-plugins")) continue;
  log(dir, [...new Set(a.flatMap((f) => [...deps.get(f)].filter((g) => !g.startsWith(dir + "/")).map((g) => g.split("/").slice(0, 2).join("/"))))]);
}
log("dsh test imports", files.filter((f) => test(f) && !f.startsWith("dsh-plugins") && /dsh-plugins/.test(read(f))).length);
log("sim", files.filter((f) => f.startsWith("scripts/sim-body-")).length);
log("fs importers", active.filter((f) => [...new vm.SourceTextModule(raw.get(f)).moduleRequests].some((x) => x.specifier.startsWith("node:fs"))).length);
