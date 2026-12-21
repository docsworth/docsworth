import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A TLS front for a team server in tests, as `tailscale serve` or Caddy would be: HTTPS on
// 127.0.0.1, forwarding every request to the server with its Host kept. Its certificate is one
// openssl makes here, for 127.0.0.1 and localhost (on macOS and CI's Ubuntu openssl is there;
// without it a test fails, not skips).

/** A self-signed certificate for 127.0.0.1 and localhost, valid two days. */
export function testCertificate(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-cert-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(dir, "front.key"),
        "-out",
        join(dir, "front.pem"),
        "-days",
        "2",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    return { key: readFileSync(join(dir, "front.key"), "utf8"), cert: readFileSync(join(dir, "front.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Starts the front on 127.0.0.1 (port 0: the OS picks), forwarding to `target()`. Its port, and how to stop it. */
export async function tlsFront(keys: { key: string; cert: string }, target: () => number, port = 0): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createHttpsServer(keys, (req, res) => {
    const out = httpRequest({ host: "127.0.0.1", port: target(), method: req.method, path: req.url, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    out.on("error", () => res.writeHead(502).end());
    req.pipe(out);
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", () => done()));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done()))),
  };
}
