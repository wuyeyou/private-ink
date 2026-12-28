import fs from "node:fs";
const [port, path] = process.argv.slice(2);
const pages = await (
  await fetch("http://127.0.0.1:" + port + "/json/list")
).json();
const page = pages.find(
  (p) => p.type === "page" && p.url.startsWith("app://obsidian.md"),
);
if (!page) throw Error("No isolated desktop page");
const socket = new WebSocket(page.webSocketDebuggerUrl);
socket.onopen = () =>
  socket.send(
    JSON.stringify({
      id: 2,
      method: "Emulation.setDeviceMetricsOverride",
      params: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
    }),
  );
socket.onmessage = ({ data }) => {
  const r = JSON.parse(data);
  if (r.id === 2)
    setTimeout(
      () =>
        socket.send(
          JSON.stringify({
            id: 1,
            method: "Page.captureScreenshot",
            params: { format: "png" },
          }),
        ),
      500,
    );
  if (r.id !== 1) return;
  fs.writeFileSync(path, Buffer.from(r.result.data, "base64"));
  socket.close();
};
