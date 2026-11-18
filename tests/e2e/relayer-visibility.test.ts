import { describe, expect, test } from "bun:test";
import { waitForTransactionVisibility } from "@/workers/relayer/relayer.service";

function clock() {
  let now = 0;
  return { now: () => now, sleep: async (ms: number) => { now += ms; }, elapsed: () => now };
}

describe("post-send transaction visibility", () => {
  test("returns after two consecutive SUCCESS reads instead of the full pause", async () => {
    const time = clock();
    const reads: number[] = [];
    const visible = await waitForTransactionVisibility(async (timeoutMs) => { reads.push(timeoutMs); return "SUCCESS"; },
      { now: time.now, sleep: time.sleep });
    expect(visible).toBe(true);
    expect(reads).toHaveLength(2);
    expect(time.elapsed()).toBe(250);
  });

  test("restarts the count when a lagging read misses the transaction", async () => {
    const time = clock();
    const statuses = ["SUCCESS", "NOT_FOUND", "SUCCESS", "SUCCESS"];
    const visible = await waitForTransactionVisibility(async () => statuses.shift(), { now: time.now, sleep: time.sleep });
    expect(visible).toBe(true);
    expect(statuses).toHaveLength(0);
    expect(time.elapsed()).toBe(750);
  });

  test("treats read errors as not visible and never waits past the former 3.5 s pause", async () => {
    const time = clock();
    let reads = 0;
    const visible = await waitForTransactionVisibility(async () => { reads++; throw new Error("rpc down"); },
      { now: time.now, sleep: time.sleep });
    expect(visible).toBe(false);
    expect(time.elapsed()).toBe(3_500);
    expect(reads).toBe(14);
  });
});
