import https from "node:https";
import http from "node:http";
import fs from "node:fs";

const port = Number(process.env.ACALYS_TLS_PROXY_PORT ?? 3443);
const upstreamHost = process.env.ACALYS_TLS_UPSTREAM_HOST ?? "127.0.0.1";
const upstreamPort = Number(process.env.ACALYS_TLS_UPSTREAM_PORT ?? 3000);
const keyPath = process.env.ACALYS_TLS_KEY;
const certPath = process.env.ACALYS_TLS_CERT;
if (!keyPath || !certPath) throw new Error("ACALYS_TLS_KEY and ACALYS_TLS_CERT are required");

const server = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (request, response) => {
  const headers = { ...request.headers };
  headers.host = `localhost:${port}`;
  headers["x-forwarded-for"] = request.socket.remoteAddress?.replace(/^::ffff:/, "") || "127.0.0.1";
  headers["x-forwarded-proto"] = "https";

  const upstream = http.request({
    host: upstreamHost,
    port: upstreamPort,
    method: request.method,
    path: request.url,
    headers,
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  upstream.on("error", (error) => {
    if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain" });
    response.end(`upstream unavailable: ${error.message}`);
  });
  request.pipe(upstream);
});

server.on("clientError", (_error, socket) => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"));
server.listen(port, "127.0.0.1", () => process.stdout.write(`TLS ingress listening on https://localhost:${port}\n`));

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
