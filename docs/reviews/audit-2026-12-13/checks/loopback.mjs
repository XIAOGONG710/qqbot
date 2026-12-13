// 在项目根运行 node docs/reviews/audit-2026-12-13/review.mjs loopback
import net from "node:net";
for (let i = 0; i < 2; i++) {
  await new Promise((resolve) => {
    const s = net.createServer((c) => c.end("ok"));
    s.listen(0, "127.0.0.1", () => {
      let time = Date.now();
      let sock = net.connect(s.address().port, "127.0.0.1");
      sock.setTimeout(1800, () => sock.destroy(Error("timer")));
      sock.on("error", (e) => console.log(process.version, e.code || e.message, Date.now() - time));
      sock.on("data", (b) => console.log(process.version, b.toString(), Date.now() - time));
      sock.on("close", () => s.close(resolve));
    });
  });
}
