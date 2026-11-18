export class StepTimer {
  private readonly startedAt: number;
  private lastAt: number;
  private readonly steps: Array<[string, number]> = [];

  constructor(private readonly now: () => number = Date.now) {
    this.startedAt = now();
    this.lastAt = this.startedAt;
  }

  mark(step: string): void {
    this.markAt(step, this.now());
  }

  markAt(step: string, at: number): void {
    this.steps.push([step, Math.max(0, at - this.lastAt)]);
    this.lastAt = Math.max(this.lastAt, at);
  }

  add(step: string, milliseconds: number): void {
    this.steps.push([step, milliseconds]);
  }

  summary(): string {
    const total = seconds(this.now() - this.startedAt);
    return this.steps.length
      ? `${total} (${this.steps.map(([step, milliseconds]) => `${step} ${seconds(milliseconds)}`).join(", ")})`
      : total;
  }
}

function seconds(milliseconds: number): string {
  return `${(milliseconds / 1_000).toFixed(1)}s`;
}
