// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs relay
import { createRelayCore } from "./packages/chat-bridge/src/core.ts";
import { createLedger, memoryLedgerStorage } from "./packages/chat-bridge/src/ledger.ts";
const log = console.log, db = memoryLedgerStorage(), ledger = createLedger(db), pushed = [], core = createRelayCore({ config: { ownerId: 10001, selfId: 2e4, delivery: "both" }, ledger, media: {}, now: () => 18e11, upstream: { connected: () => false }, koishi: { connected: () => true, push: (e) => pushed.push(e) }, apps: { broadcast: () => {
} }, log: () => {
} });
for (const i of [1, 1, 2]) core.handleUpstreamEvent({ post_type: "message", message_type: "private", user_id: 10001, message_id: 33, real_seq: String(i), time: 18e8 + i, message: [{ type: "text", data: { text: "sample-" + i } }] });
await core.idle();
log("owner mirror count", ledger.seq, ledger.recentMessages(10).map((m) => m.parts[0].text));
for (const text of ["first", "first", "other"]) log("frame", text, await core.appCommand({ type: "send", clientId: "synth-1", parts: [{ kind: "text", text }] }));
log("pushed", pushed.length);
