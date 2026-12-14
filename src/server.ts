import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { Report } from "./types.ts";

export function webHtml(): string {
  return readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
}

/** Local-only dashboard: binds to 127.0.0.1 unless told otherwise, serves one page and one JSON route. */
export function startServer(getReport: () => Report, opts: { port: number; host?: string }): Promise<Server> {
  const html = webHtml();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const common = { "x-content-type-options": "nosniff", "cache-control": "no-store", "referrer-policy": "no-referrer" };
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, common); res.end(); return; }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { ...common, "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:" });
      let initial = "";
      try { initial = '<script id="initial" type="application/json">' + JSON.stringify(getReport()).replace(/</g, "\\u003c") + "</script>"; } catch { /* the page fetches on its own */ }
      res.end(html.replace("<!--INITIAL-->", initial)); return;
    }
    if (url.pathname === "/api/report") {
      try {
        const body = JSON.stringify(getReport());
        res.writeHead(200, { ...common, "content-type": "application/json; charset=utf-8" });
        res.end(body);
      } catch (e) {
        res.writeHead(500, { ...common, "content-type": "application/json" });
        res.end(JSON.stringify({ error: (e as Error).message }));
      }
      return;
    }
    res.writeHead(404, { ...common, "content-type": "text/plain" }); res.end("not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host ?? "127.0.0.1", () => resolve(server));
  });
}
