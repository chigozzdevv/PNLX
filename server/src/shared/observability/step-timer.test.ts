import { describe, expect, test } from "bun:test";
import { StepTimer } from "@/shared/observability/step-timer";

describe("step timer", () => {
  test("reports the total and each step in seconds", () => {
    let now = 1_000;
    const timer = new StepTimer(() => now);
    now += 1_200; timer.mark("checks");
    timer.markAt("verify tx", now + 9_800);
    timer.markAt("submit tx", now + 19_800);
    now += 21_000; timer.mark("confirm");
    timer.add("bb prove", 3_600);
    expect(timer.summary()).toBe("22.2s (checks 1.2s, verify tx 9.8s, submit tx 10.0s, confirm 1.2s, bb prove 3.6s)");
  });

  test("prints only the total before any step", () => {
    let now = 0;
    const timer = new StepTimer(() => now);
    now = 450;
    expect(timer.summary()).toBe("0.5s");
  });
});
