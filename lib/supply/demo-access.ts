import type { IncomingMessage } from "node:http";

export function allowSupplyDemo(request: IncomingMessage) {
  const address = request.socket.remoteAddress;
  return process.env.NODE_ENV === "development" && process.env.WAK_SUPPLY_DEMO === "1"
    && (address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1")
    && /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(request.headers.host ?? "");
}
