/**
 * Read-only HTTP API for the frontend. Every response is JSON with bigints as
 * strings (`@ramphub-perp/sdk` json.ts). The frontend reads the chain
 * directly when this service is unreachable.
 */

import { createServer, type Server } from "node:http";

import { PolicyStatus } from "@ramphub-perp/sdk";

import type { Store } from "./db.js";

const STATUSES: Record<string, PolicyStatus> = {
  active: PolicyStatus.Active,
  closing: PolicyStatus.Closing,
  closed: PolicyStatus.Closed,
};

export type ApiResult = { status: number; body: unknown };

export function route(store: Store, method: string, url: URL): ApiResult {
  if (method !== "GET") return { status: 405, body: { error: "read-only API" } };
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length === 1 && parts[0] === "health") {
    return {
      status: 200,
      body: {
        ok: true,
        lastSyncSlot: store.meta("lastSyncSlot"),
        lastSyncAt: store.meta("lastSyncAt"),
        ...store.counts(),
      },
    };
  }
  if (parts[0] !== "policies") return { status: 404, body: { error: "not found" } };
  if (parts.length === 1) {
    const statusName = url.searchParams.get("status");
    if (statusName !== null && !(statusName in STATUSES)) {
      return { status: 400, body: { error: "status must be active, closing or closed" } };
    }
    const owner = url.searchParams.get("owner") ?? undefined;
    return {
      status: 200,
      body: store.policies({
        ...(owner ? { owner } : {}),
        ...(statusName ? { status: STATUSES[statusName]! } : {}),
      }),
    };
  }
  const policy = store.policy(parts[1]!);
  if (!policy) return { status: 404, body: { error: "unknown policy" } };
  if (parts.length === 2)
    return { status: 200, body: { ...policy, steps: store.steps(parts[1]!) } };
  if (parts.length === 3 && parts[2] === "steps") {
    return { status: 200, body: store.steps(parts[1]!) };
  }
  return { status: 404, body: { error: "not found" } };
}

export function startApi(store: Store, port: number, host = "127.0.0.1"): Promise<Server> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const { status, body } =
      request.method === "OPTIONS"
        ? { status: 204, body: null }
        : route(store, request.method ?? "GET", url);
    response.writeHead(status, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, OPTIONS",
      "cache-control": "no-store",
    });
    response.end(body === null ? "" : JSON.stringify(body));
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}
