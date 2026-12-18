/** Runs all measurements on the virtual clock and reports numbers, not only pass or fail. */
import { bucketTests } from './tests/bucket.ts';
import { handTests } from './tests/hands.ts';
import { lookTests } from './tests/look.ts';
import { moveTests } from './tests/move.ts';
import { orbTests } from './tests/orb.ts';
import { robustTests } from './tests/robust.ts';

/** Collects the claims of one test. */
export class Check {
  readonly lines: string[] = [];
  failed = 0;
  /** `value` has to lie between `low` and `high`. */
  within(what: string, value: number, low: number, high: number): void {
    const good = value >= low && value <= high;
    if (!good) this.failed++;
    this.lines.push(`${good ? 'ok  ' : 'FAIL'} ${what}: ${round(value)}${good ? '' : ` (wanted ${round(low)} .. ${round(high)})`}`);
  }
  near(what: string, value: number, wanted: number, share: number): void {
    const slack = Math.abs(wanted) * share;
    const good = Math.abs(value - wanted) <= slack;
    if (!good) this.failed++;
    this.lines.push(`${good ? 'ok  ' : 'FAIL'} ${what}: ${round(value)} (wanted ${round(wanted)} +- ${round(share * 100)} %)`);
  }
  yes(what: string, good: boolean, detail = ''): void {
    if (!good) this.failed++;
    this.lines.push(`${good ? 'ok  ' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
  }
  note(text: string): void { this.lines.push(`     ${text}`); }
}

export type Test = [name: string, run: (c: Check) => void | Promise<void>];

const round = (v: number): string => (Math.abs(v) >= 100 ? v.toFixed(1) : Math.abs(v) >= 1 ? v.toFixed(3) : v.toPrecision(3));

export async function runTests(only?: string): Promise<{ failed: number; text: string }> {
  const out: string[] = [];
  let failed = 0;
  for (const [name, run] of [...lookTests, ...moveTests, ...handTests, ...bucketTests, ...orbTests, ...robustTests]) {
    if (only && !only.split(',').some((part) => name.includes(part))) continue;
    const c = new Check();
    try { await run(c); } catch (e) { c.yes(`threw ${(e as Error).stack ?? String(e)}`, false); }
    failed += c.failed;
    out.push(`${c.failed ? 'FAILED' : 'passed'}  ${name}`, ...c.lines.map((l) => `    ${l}`));
    await new Promise((r) => setTimeout(r));
  }
  return { failed, text: out.join('\n') };
}
