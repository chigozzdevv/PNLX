import type { BatchExecutionRunRecord } from "@pnlx/protocol-types";
import type { AlertMessage } from "@/workers/alerts/alert-email";

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_REPEAT_MS = 6 * 60 * 60_000;
const MAX_DETAIL_LENGTH = 2_000;

export interface AlertProbe {
  id: string;
  summary: string;
  graceMs: number;
  check(now: number): Promise<string | undefined> | string | undefined;
}

interface Incident {
  detail: string;
  notifiedAt?: number;
  notifications: number;
  since: number;
}

export class AlertMonitorService {
  private readonly incidents = new Map<string, Incident>();
  private running = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;

  constructor(
    private readonly probes: AlertProbe[],
    private readonly send: (message: AlertMessage) => Promise<void>,
    private readonly options: { context?: string; intervalMs?: number; now?: () => number; repeatMs?: number } = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.runOnce(), this.options.intervalMs ?? DEFAULT_INTERVAL_MS);
    (this.timer as { unref?: () => void }).unref?.();
    console.log(`[AlertMonitorService] email alerts running: ${this.probes.map((probe) => probe.id).join(", ")}`);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async runOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const probe of this.probes) await this.evaluate(probe);
    } finally {
      this.running = false;
    }
  }

  private async evaluate(probe: AlertProbe): Promise<void> {
    const now = this.now();
    let detail: string | undefined;
    try {
      detail = await probe.check(now);
    } catch (error) {
      console.error(`[AlertMonitorService] ${probe.id} check failed: ${errorMessage(error)}`);
      return;
    }
    const incident = this.incidents.get(probe.id);
    if (detail === undefined) {
      if (!incident) return;
      if (incident.notifiedAt === undefined || await this.deliver(probe, incident, "resolved", now)) {
        this.incidents.delete(probe.id);
      }
      return;
    }
    const current = incident ?? { detail, notifications: 0, since: now };
    current.detail = detail.slice(0, MAX_DETAIL_LENGTH);
    this.incidents.set(probe.id, current);
    const due = current.notifiedAt === undefined
      ? now - current.since >= probe.graceMs
      : now - current.notifiedAt >= (this.options.repeatMs ?? DEFAULT_REPEAT_MS);
    if (!due) return;
    const kind = current.notifications === 0 ? "alert" : "reminder";
    if (await this.deliver(probe, current, kind, now)) {
      current.notifiedAt = now;
      current.notifications += 1;
    }
  }

  private async deliver(probe: AlertProbe, incident: Incident, kind: "alert" | "reminder" | "resolved", now: number): Promise<boolean> {
    const prefix = kind === "alert" ? "" : kind === "reminder" ? "Still failing: " : "Resolved: ";
    const minutes = Math.max(1, Math.round((now - incident.since) / 60_000));
    const lines = kind === "resolved"
      ? [`Resolved after about ${minutes} min.`, "", `Last problem seen: ${incident.detail}`]
      : [incident.detail, "", `Started: ${new Date(incident.since).toISOString()} (${minutes} min ago)`];
    if (this.options.context) lines.push(this.options.context);
    try {
      await this.send({
        idempotencyKey: `pnlx-alert:${probe.id}:${incident.since}:${kind}:${incident.notifications}`,
        subject: `[PNLX] ${prefix}${probe.summary}`,
        text: lines.join("\n"),
      });
      return true;
    } catch (error) {
      console.error(`[AlertMonitorService] ${probe.id} ${kind} email failed: ${errorMessage(error)}`);
      return false;
    }
  }
}

/** A reservation that has failed once stays reported until it settles or is retired, even between retries. */
export function stuckBatchProbe(store: { batchExecutionRuns: Map<string, BatchExecutionRunRecord> }, graceMs = 5 * 60_000): AlertProbe {
  const firstFailedAt = new Map<string, number>();
  return {
    id: "stuck-batch",
    summary: "Batch settlement is failing and holding orders",
    graceMs,
    check(now) {
      const held = [...store.batchExecutionRuns.values()].filter((record) =>
        (record.status === "running" || record.status === "failed") &&
        Boolean(record.submissionAttempted || record.settlementDigest || record.intentCommitments?.length));
      const heldIds = new Set<string>(held.map((record) => record.runId));
      for (const runId of firstFailedAt.keys()) if (!heldIds.has(runId)) firstFailedAt.delete(runId);
      for (const record of held) {
        if (record.status === "failed" && !firstFailedAt.has(record.runId)) firstFailedAt.set(record.runId, now);
      }
      const failing = held.filter((record) => firstFailedAt.has(record.runId));
      if (!failing.length) return undefined;
      const runs = failing.slice(0, 3).map((record) =>
        `- ${record.marketId} ${record.batchId}: ${record.status} in ${record.phase ?? "unknown"} phase, ` +
        `${record.intentCommitments?.length ?? 0} orders held, first failure seen ` +
        `${new Date(firstFailedAt.get(record.runId)!).toISOString()}` +
        (record.reason ? `\n  Last reason: ${record.reason.slice(0, 400)}` : ""));
      return [`${failing.length} batch run(s) are failing. New batches cannot be planned until they settle or are reconciled.`,
        ...runs].join("\n");
    },
  };
}

export function matcherHealthProbe(url: string, token?: string, graceMs = 3 * 60_000): AlertProbe {
  return {
    id: "proving-unavailable",
    summary: "Settlement proving is unavailable",
    graceMs,
    async check() {
      let response: Response;
      try {
        response = await fetch(`${url.replace(/\/$/, "")}/health`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(5_000),
        });
      } catch {
        return "The matcher health request failed or timed out. Check the pnlx-matcher container.";
      }
      const body = await response.json().catch(() => undefined) as { checks?: { cpuWrap?: { detail?: unknown } } } | undefined;
      if (response.ok) return undefined;
      const wrap = body?.checks?.cpuWrap?.detail;
      return typeof wrap === "string"
        ? `CPU wrap check failed: ${wrap.slice(0, 200)}. Check pnlx-risc0-wrap.service and restart pnlx-matcher and pnlx-api if their socket mount is stale.`
        : `The matcher health check returned HTTP ${response.status}.`;
    },
  };
}

export function persistenceProbe(store: { persistenceStatus(): { healthy: boolean } }, graceMs = 60_000): AlertProbe {
  return {
    id: "persistence-unhealthy",
    summary: "Protocol state cannot be saved",
    graceMs,
    check: () => store.persistenceStatus().healthy
      ? undefined
      : "Saving protocol state to MongoDB failed, so the API now rejects every write. Check pnlx-mongo and the pnlx-api logs.",
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
