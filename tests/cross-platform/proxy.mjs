import { createHash } from "node:crypto";
// Only Android uses this loopback relay. Never log URLs or request bodies.
import http from "node:http";
import fs from "node:fs";
const file = (name) => process.env.INK_LAB_ROOT + "/" + name;
http
  .createServer((req, res) => {
    const active = (name) => fs.existsSync(file(name));
    if (active("offline")) return req.destroy();
    if (req.method === "POST" && req.url.endsWith("/CommitSnapshot"))
      fs.appendFileSync(file("commits"), "1");
    const up = http.request(
      {
        hostname: "127.0.0.1",
        port: 19725,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (reply) => {
        if (req.method === "POST" && req.url.endsWith("/GetManifest"))
          fs.appendFileSync(file("pulls"), reply.headers["x-ink-manifest-kind"] === "delta" ? "D" : "F");
        if (
          active("commit") &&
          req.method === "POST" &&
          req.url.endsWith("/CommitSnapshot")
        ) {
          fs.writeFileSync(file("held"), "");
          const timer = setInterval(() => {
            if (active("commit") && !res.destroyed) return;
            clearInterval(timer);
            reply.destroy();
            res.destroy();
          }, 100);
          return;
        }
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    up.on("error", () => res.destroy());
    res.on("close", () => up.destroy());
    // Synthetic vault only. Match this exact encrypted prefix to the later
    // history object. Never store the bytes, upload URL or grant.
    const mark = (name, chunk) => {
      fs.writeFileSync(file(name), JSON.stringify({
        size: chunk.length,
        prefix: createHash("sha256").update(chunk).digest("hex"),
      }), { flag: "wx" });
    };
    if (active("reload") && req.method === "PUT") {
      req.once("readable", () => {
        const chunk = req.read();
        if (!chunk) return;
        req.unshift(chunk);
        mark("blocked", chunk);
      });
      const timer = setInterval(() => {
        if (active("reload") && !res.destroyed) return;
        clearInterval(timer);
        if (!res.destroyed) req.pipe(up);
      }, 50);
      return;
    }
    if (active("pause") && req.method === "PUT") {
      req.once("data", (chunk) => {
        req.pause();
        up.write(chunk.subarray(0, 1));
        mark("partial", chunk);
      });
      return;
    }
    req.pipe(up);
  })
  .listen(19726, "127.0.0.1");
