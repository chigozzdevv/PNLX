import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { BatchExecutionRunRecord, Hex } from "@pnlx/protocol-types";
import { sendAlertEmail, type AlertMessage } from "@/workers/alerts/alert-email";
import {
  AlertMonitorService,
  matcherHealthProbe,
  persistenceProbe,
  stuckBatchProbe,
  type AlertProbe,
} from "@/workers/alerts/alert-monitor.service";

const MINUTE = 60_000;
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  (console.error as { mockRestore?: () => void }).mockRestore?.();
});

function monitor(probes: AlertProbe[], options: { fail?: () => boolean } = {}) {
  let now = 1_000_000;
  const sent: AlertMessage[] = [];
  const service = new AlertMonitorService(probes, async (message) => {
    if (options.fail?.()) throw new Error("provider down");
    sent.push(message);
  }, { now: () => now, repeatMs: 60 * MINUTE, context: "Network: testnet" });
  return { service, sent, advance: (ms: number) => { now += ms; } };
}

function toggle(graceMs: number) {
  const state = { detail: undefined as string | undefined };
  const probe: AlertProbe = { id: "probe", summary: "Something broke", graceMs, check: () => state.detail };
  return { probe, state };
}

describe("alert monitor", () => {
  test("waits for the grace period, reminds while failing, and sends one resolution", async () => {
    const { probe, state } = toggle(5 * MINUTE);
    const { service, sent, advance } = monitor([probe]);
    state.detail = "wrap unreachable";
    await service.runOnce();
    advance(4 * MINUTE); await service.runOnce();
    expect(sent).toHaveLength(0);
    advance(MINUTE); await service.runOnce();
    expect(sent.map((message) => message.subject)).toEqual(["[PNLX] Something broke"]);
    expect(sent[0]!.text).toContain("wrap unreachable");
    expect(sent[0]!.text).toContain("Network: testnet");
    advance(30 * MINUTE); await service.runOnce();
    expect(sent).toHaveLength(1);
    advance(30 * MINUTE); await service.runOnce();
    expect(sent.at(-1)!.subject).toBe("[PNLX] Still failing: Something broke");
    state.detail = undefined;
    advance(MINUTE); await service.runOnce();
    advance(MINUTE); await service.runOnce();
    expect(sent.map((message) => message.subject)).toEqual([
      "[PNLX] Something broke", "[PNLX] Still failing: Something broke", "[PNLX] Resolved: Something broke"]);
    expect(new Set(sent.map((message) => message.idempotencyKey)).size).toBe(3);
  });

  test("stays silent when a problem clears inside the grace period", async () => {
    const { probe, state } = toggle(5 * MINUTE);
    const { service, sent, advance } = monitor([probe]);
    state.detail = "blip";
    await service.runOnce();
    state.detail = undefined;
    advance(MINUTE); await service.runOnce();
    state.detail = "blip again";
    advance(4 * MINUTE + 30_000); await service.runOnce();
    expect(sent).toHaveLength(0);
  });

  test("retries a failed delivery on the next check with the same idempotency key", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    const { probe, state } = toggle(0);
    let failing = true;
    const { service, sent, advance } = monitor([probe], { fail: () => failing });
    state.detail = "down";
    await service.runOnce();
    expect(sent).toHaveLength(0);
    failing = false;
    advance(MINUTE); await service.runOnce();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.idempotencyKey).toBe("pnlx-alert:probe:1000000:alert:0");
  });

  test("a probe that throws is logged and never reported as resolved", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const state = { throws: false, detail: "down" as string | undefined };
    const probe: AlertProbe = { id: "flaky", summary: "Flaky", graceMs: 0,
      check: () => { if (state.throws) throw new Error("reader broke"); return state.detail; } };
    const { service, sent, advance } = monitor([probe]);
    await service.runOnce();
    state.throws = true;
    advance(MINUTE); await service.runOnce();
    expect(sent.map((message) => message.subject)).toEqual(["[PNLX] Flaky"]);
    expect(String(logged.mock.calls[0]?.[0])).toBe("[AlertMonitorService] flaky check failed: reader broke");
  });
});

describe("stuck batch probe", () => {
  const run = (patch: Partial<BatchExecutionRunRecord>): BatchExecutionRunRecord => ({
    batchId: "auto-xlm-usd-perp-162da6104a3470b1", marketId: "xlm-usd-perp", runId: "0x5d1f" as Hex,
    startedAt: 1, status: "failed", phase: "proving", intentCommitments: ["0x01", "0x02"] as Hex[],
    reason: "proving: CPU wrap service request failed (FailedToOpenSocket)", ...patch,
  });

  test("keeps reporting a failed reservation while it is retried, until it settles", () => {
    const runs = new Map<string, BatchExecutionRunRecord>();
    const probe = stuckBatchProbe({ batchExecutionRuns: runs });
    runs.set("0x5d1f", run({ status: "running", reason: undefined }));
    expect(probe.check(1)).toBeUndefined();
    runs.set("0x5d1f", run({}));
    const detail = probe.check(2) as string;
    expect(detail).toContain("1 batch run(s) are failing");
    expect(detail).toContain("xlm-usd-perp auto-xlm-usd-perp-162da6104a3470b1: failed in proving phase, 2 orders held");
    expect(detail).toContain("FailedToOpenSocket");
    runs.set("0x5d1f", run({ status: "running", reason: undefined }));
    expect(probe.check(3)).toContain("running in proving phase");
    runs.set("0x5d1f", run({ status: "settled" }));
    expect(probe.check(4)).toBeUndefined();
  });

  test("ignores skipped runs that hold nothing", () => {
    const runs = new Map([["0x9", run({ runId: "0x9" as Hex, status: "skipped", intentCommitments: [],
      reason: "batch has no crossed liquidity" })]]);
    expect(stuckBatchProbe({ batchExecutionRuns: runs }).check(1)).toBeUndefined();
  });
});

describe("dependency probes", () => {
  test("matcher probe reports the CPU wrap detail and recovers on HTTP 200", async () => {
    let response = Response.json({ ok: false, checks: { cpuWrap: { ok: false, detail: "wrap service unreachable (ENOENT)" } } }, { status: 503 });
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(input));
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer matcher-token");
      return response;
    }) as typeof fetch;
    const probe = matcherHealthProbe("http://matcher:4103/", "matcher-token");
    expect(await probe.check(0)).toStartWith("CPU wrap check failed: wrap service unreachable (ENOENT).");
    response = Response.json({ ok: true });
    expect(await probe.check(0)).toBeUndefined();
    globalThis.fetch = (async () => { throw new TypeError("connection refused"); }) as unknown as typeof fetch;
    expect(await probe.check(0)).toContain("matcher health request failed");
    expect(urls).toEqual(["http://matcher:4103/health", "http://matcher:4103/health"]);
  });

  test("persistence probe follows the store status", () => {
    let healthy = true;
    const probe = persistenceProbe({ persistenceStatus: () => ({ healthy }) });
    expect(probe.check(0)).toBeUndefined();
    healthy = false;
    expect(probe.check(0)).toContain("rejects every write");
  });
});

describe("alert email", () => {
  const config = { apiKey: "re_test_key", from: "PNLX <pnlx.updates@muwa.io>", to: ["ops@example.com"] };
  const message = { idempotencyKey: "pnlx-alert:probe:1:alert:0", subject: "[PNLX] Something broke", text: "details" };

  test("posts a plain-text email with the idempotency key", async () => {
    let captured: Request | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = new Request(input, init);
      return Response.json({ id: "email_1" });
    }) as typeof fetch;
    await sendAlertEmail(config, message);
    expect(captured!.url).toBe("https://api.resend.com/emails");
    expect(captured!.headers.get("Idempotency-Key")).toBe(message.idempotencyKey);
    expect(captured!.headers.get("Authorization")).toBe("Bearer re_test_key");
    expect(await captured!.json()).toEqual({ from: config.from, to: config.to, subject: message.subject, text: "details" });
  });

  test("never surfaces the provider body or the key in errors", async () => {
    globalThis.fetch = (async () => Response.json({ message: "bad key re_test_key ops@example.com" }, { status: 403 })) as unknown as typeof fetch;
    await expect(sendAlertEmail(config, message)).rejects.toThrow(/^Resend alert request failed \(HTTP 403\)\.$/);
    globalThis.fetch = (async () => { throw new Error("socket closed re_test_key"); }) as unknown as typeof fetch;
    await expect(sendAlertEmail(config, message)).rejects.toThrow(/^Resend alert request failed before a response was received\.$/);
  });
});
