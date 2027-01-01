// oxlint-disable effecttsgo/node-builtin-import -- runs on its own, without packages.
/**
 * The only way out for a sandbox whose template limits the network. It looks at the name that a
 * request asks for, never inside what is encrypted.
 */
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

const PORTS = new Set([80, 443]);
const MAX_LOGGED = 1_000;

/** An entry with a port allows that port of the host alone. */
export const isAllowed = (domains: ReadonlyArray<string>, hostname: string, port: number) => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return domains.some((domain) =>
    domain.includes(":")
      ? domain === `${host}:${port}`
      : PORTS.has(port) &&
        (domain.startsWith("*.") ? host.endsWith(domain.slice(1)) : host === domain),
  );
};

export const createProxyServer = (
  domains: ReadonlyArray<string>,
  log: (message: string) => void = console.log,
): NodeHttp.Server => {
  const logged = new Set<string>();
  /** Each name once: it is how an administrator learns what the list lacks. */
  const refuse = (host: string) => {
    if (logged.has(host) || logged.size >= MAX_LOGGED) return;
    logged.add(host);
    log(`Refused ${JSON.stringify(host.slice(0, 255))}`);
  };

  const server = NodeHttp.createServer((request, response) => {
    const answer = (status: number, message: string) => {
      request.resume();
      response.writeHead(status, { "content-type": "text/plain" }).end(`${message}\n`);
    };
    const url = URL.parse(request.url ?? "");
    if (url?.protocol !== "http:") return answer(400, "This is a proxy for sandboxes.");
    const port = Number(url.port || 80);
    if (!isAllowed(domains, url.hostname, port)) {
      refuse(url.host);
      return answer(403, "This sandbox's template does not allow that domain.");
    }
    const { "proxy-connection": _, "proxy-authorization": __, ...headers } = request.headers;
    const upstream = NodeHttp.request(
      url,
      // The name that was checked, and not another one that the same server answers to.
      { method: request.method, headers: { ...headers, host: url.host }, agent: false },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        NodeStream.pipeline(reply, response, () => {});
      },
    );
    upstream.on("error", () =>
      response.headersSent ? response.destroy() : answer(502, "The site could not be reached."),
    );
    NodeStream.pipeline(request, upstream, () => {});
    return undefined;
  });

  server.on("connect", (request: NodeHttp.IncomingMessage, client: NodeNet.Socket, head) => {
    client.on("error", () => client.destroy());
    const url = URL.parse(`http://${request.url}`);
    // `URL` leaves out the port 80.
    const port = Number(url?.port || 80);
    if (!url || !isAllowed(domains, url.hostname, port)) {
      refuse(request.url ?? "");
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    let isConnected = false;
    const upstream = NodeNet.connect(port, url.hostname, () => {
      isConnected = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on("error", () => {
      if (!isConnected) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    upstream.on("close", () => isConnected && client.destroy());
    client.on("close", () => upstream.destroy());
  });
  return server;
};

if (import.meta.main) {
  const domains = (process.env["ALLOWED_DOMAINS"] ?? "").split(",").filter(Boolean);
  createProxyServer(domains).listen(Number(process.env["PORT"] || 3128));
}
