export interface TradeTimer {
  step(name: string): void;
  summary(): string;
}

export function createTradeTimer(now: () => number = () => performance.now()): TradeTimer {
  const startedAt = now();
  let lastAt = startedAt;
  const steps: Array<[string, number]> = [];
  return {
    step(name) {
      const at = now();
      steps.push([name, at - lastAt]);
      lastAt = at;
    },
    summary() {
      const parts = steps.map(([name, milliseconds]) => `${name} ${seconds(milliseconds)}`);
      return `${seconds(now() - startedAt)}${parts.length ? ` (${parts.join(", ")})` : ""}`;
    },
  };
}

export function logTradeTiming(line: string): void {
  if (process.env.NODE_ENV !== "test") console.info(line);
}

function seconds(milliseconds: number): string {
  return `${(milliseconds / 1_000).toFixed(1)}s`;
}
