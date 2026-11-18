import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ProtectionKeeperService } from "@/workers/protection-keeper/protection-keeper.service";

const position = {
  marketId: "missing-market",
  positionCommitment: `0x${"ab".repeat(32)}`,
  positionNullifier: `0x${"cd".repeat(32)}`,
  status: "open",
};

function keeper(recover: () => Promise<void> = async () => {}) {
  const store = { markets: new Map(), positionLifecycle: new Map([[position.positionCommitment, position]]) };
  return new ProtectionKeeperService({ store } as never, { recoverPendingPairs: recover } as never, {} as never);
}

describe("protection keeper failure logging", () => {
  afterEach(() => { (console.error as { mockRestore?: () => void }).mockRestore?.(); });

  test("counts every failure but logs each distinct error once per interval", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const service = keeper();
    await service.runOnce();
    await service.runOnce();
    expect(service.status.failures).toBe(2);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0]?.[0])).toStartWith("[ProtectionKeeperService] position protection failed for 0xabababababababab: ");
  });

  test("logs pending pair recovery failures separately from position failures", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const service = keeper(async () => { throw new Error("pair recovery unavailable"); });
    await service.runOnce();
    expect(service.status.failures).toBe(2);
    expect(logged.mock.calls.map((call) => String(call[0]))).toContain(
      "[ProtectionKeeperService] pending pair recovery failed: pair recovery unavailable");
  });
});
