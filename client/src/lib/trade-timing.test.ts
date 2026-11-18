import { describe, expect, test } from "bun:test";
import { createTradeTimer } from "@/lib/trade-timing";

describe("trade timer", () => {
  test("measures each submit step from the previous one", () => {
    let now = 0;
    const timer = createTradeTimer(() => now);
    now = 300; timer.step("health");
    now = 7_300; timer.step("proof");
    now = 40_300; timer.step("POST /intents");
    expect(timer.summary()).toBe("40.3s (health 0.3s, proof 7.0s, POST /intents 33.0s)");
  });
});
