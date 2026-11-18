import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnv } from "@/config/env";
import { registerHealthRoute } from "@/features/health/health.route";
import { Router } from "@/shared/http/router";
import { createExecutor } from "@/workers/executor/executor.worker";
import { createMatcherApp, createMatcherAppAsync } from "@/workers/matcher/matcher.app";

describe("matcher health", () => {
  for (const [name, create] of [
    ["synchronous", createMatcherApp],
    ["asynchronous", createMatcherAppAsync],
  ] as const) {
    test(`${name} app observes liveness without executing a proof or changing orders`, async () => {
      const executor = createExecutor();
      const app = await create({ executor, token: "internal-matcher-token" });
      const response = await app.handle(new Request("http://matcher.local/health", {
        headers: { authorization: "Bearer internal-matcher-token" },
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        service: "pnlx-matcher",
        scope: "service-liveness",
        proofExecutionChecked: false,
      });
      expect(executor.store.intents.size).toBe(0);
      expect(executor.store.settlements.size).toBe(0);
      expect(executor.store.proofs.size).toBe(0);

      const unauthorized = await app.handle(new Request("http://matcher.local/health"));
      expect(unauthorized.ok).toBe(false);
      expect(await unauthorized.text()).not.toContain("internal-matcher-token");
    });
  }

  test("API live dependency check reaches the real authenticated matcher health route", async () => {
    const matcher = await createMatcherAppAsync({ token: "matcher-health-token" });
    const api = new Router();
    const env = {
      ...loadEnv(),
      mongodbUri: "",
      oracleOnchainRequired: false,
      settlementsOnchainRequired: false,
      privateMatchingRequired: true,
      matcherServiceUrl: "http://matcher.local",
      matcherServiceToken: "matcher-health-token",
    };
    registerHealthRoute(api, env);
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request.url);
      return matcher.handle(request);
    }) as typeof fetch;
    try {
      const response = await api.handle(new Request("http://api.local/health/live"));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        scope: "dependency-observation",
        checks: { matcher: { ok: true }, persistence: { ok: true } },
        verifierAuthorityChecked: false,
      });
      expect(requests).toEqual(["http://matcher.local/health"]);

      env.matcherServiceToken = "incorrect-token";
      const denied = await api.handle(new Request("http://api.local/health/live"));
      expect(denied.status).toBe(503);
      expect(await denied.json()).toMatchObject({ ok: false, checks: { matcher: { ok: false } } });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("reports the CPU wrap socket the RunPod prover depends on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pnlx-wrap-health-"));
    const socket = join(dir, "prover.sock");
    const wrap = Bun.serve({ unix: socket, fetch: (request) => new URL(request.url).pathname === "/health"
      ? Response.json({ ok: true, busy: false }) : new Response(null, { status: 404 }) });
    try {
      const health = async (cpuWrapSocket: string) => {
        const app = await createMatcherAppAsync({ cpuWrapSocket });
        const response = await app.handle(new Request("http://matcher.local/health"));
        return { status: response.status, body: await response.json() };
      };
      expect(await health(socket)).toEqual({ status: 200, body: { ok: true, service: "pnlx-matcher",
        scope: "service-liveness", proofExecutionChecked: false, checks: { cpuWrap: { ok: true, detail: "reachable" } } } });
      expect(await health(join(dir, "missing.sock"))).toMatchObject({ status: 503,
        body: { ok: false, checks: { cpuWrap: { ok: false, detail: expect.stringMatching(/^wrap service unreachable \(\w+\)$/) } } } });
      expect(await health("")).toMatchObject({ status: 503,
        body: { ok: false, checks: { cpuWrap: { ok: false, detail: "PNLX_RISC0_WRAP_SOCKET is not configured" } } } });
    } finally {
      wrap.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("API live dependency check names an unreachable CPU wrap service", async () => {
    const matcher = await createMatcherAppAsync({ cpuWrapSocket: join(tmpdir(), "pnlx-no-such-wrap.sock") });
    const api = new Router();
    registerHealthRoute(api, { ...loadEnv(), mongodbUri: "", oracleOnchainRequired: false,
      settlementsOnchainRequired: false, privateMatchingRequired: true, matcherServiceUrl: "http://matcher.local" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      matcher.handle(new Request(input, init))) as typeof fetch;
    try {
      const response = await api.handle(new Request("http://api.local/health/live"));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ ok: false,
        checks: { matcher: { ok: false, detail: expect.stringMatching(/^cpu wrap: wrap service unreachable \(\w+\)$/) } } });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
