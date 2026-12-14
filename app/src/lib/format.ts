// Display helpers. Pure functions, unit-tested.
import { formatUnits, hexToString, type Hex } from 'viem';

export const STATUS_NAMES = ['None', 'Pending', 'Released', 'Locked', 'Cancelled'] as const;
export type StatusName = (typeof STATUS_NAMES)[number];
export const VERDICT_NAMES = ['None', 'Clean', 'Suspicious'] as const;
export type VerdictName = (typeof VERDICT_NAMES)[number];

export const Status = { None: 0, Pending: 1, Released: 2, Locked: 3, Cancelled: 4 } as const;
export const Verdict = { None: 0, Clean: 1, Suspicious: 2 } as const;

export function statusName(s: number): StatusName | `unknown(${number})` {
  return STATUS_NAMES[s] ?? `unknown(${s})`;
}

export function verdictName(v: number): VerdictName | `unknown(${number})` {
  return VERDICT_NAMES[v] ?? `unknown(${v})`;
}

/** The word the model answers in the prompt for a verdict: CLEAN, or FLAG for Suspicious (SPEC § 1). */
export function promptWord(v: number): string {
  if (v === Verdict.Clean) return 'CLEAN';
  if (v === Verdict.Suspicious) return 'FLAG';
  return '';
}

/** A bytes32 label (`"mock"`, `"fast"`, `"timeout"`) as text. Trailing zero bytes are dropped. */
export function bytes32ToLabel(b: Hex): string {
  const trimmed = b.replace(/(00)+$/, '');
  if (trimmed === '0x') return '';
  try {
    return hexToString(trimmed as Hex);
  } catch {
    return b;
  }
}

export interface RouteInfo {
  label: string;
  /** True only for a route whose verifier checks a proof. A mock route is never "verified by proof". */
  proofChecked: boolean;
  /** One plain sentence for the UI. */
  description: string;
}

/** What a verifier route label means. SPEC § 2.6. */
export function routeInfo(label: string): RouteInfo {
  if (label === 'mock') {
    return {
      label,
      proofChecked: false,
      description: 'MockVerifier: no proof is checked. The demo sets which claim it accepts. Anvil only.',
    };
  }
  if (label === 'sp1-groth16') {
    return {
      label,
      proofChecked: true,
      description: 'ZkVmVerifier: an SP1 Groth16 proof that the pinned FlashProve verifier accepted the claim.',
    };
  }
  return { label: label || '(none)', proofChecked: false, description: 'Unknown verifier route.' };
}

/** How a verdict was accepted, in words that never call a mock verdict "verified by proof". */
export function verdictSourceText(route: string): string {
  return routeInfo(route).proofChecked ? 'verified by proof (sp1-groth16)' : `accepted by the ${route || 'unknown'} route, no proof checked`;
}

/**
 * What the details page's proof box may say. Only an accepted verdict on a proof-checking route is "verified by
 * proof". With no verdict yet nothing was checked, whatever the epoch's route.
 */
export type ProofStatus = 'verified' | 'not-checked' | 'no-verdict';

export function proofStatus(verdictRoute: string | undefined): ProofStatus {
  if (verdictRoute === undefined) return 'no-verdict';
  return routeInfo(verdictRoute).proofChecked ? 'verified' : 'not-checked';
}

/**
 * The verdict word, with who chose it. "The model's word" only where a proof was checked; on the mock route
 * the scenario code or the pipeline's mock rule chose it and no model ran.
 */
export function verdictWordText(v: number, route: string): string {
  const word = promptWord(v);
  if (routeInfo(route).proofChecked) return `the model's word: ${word}`;
  if (route === 'mock') return `prompt word: ${word}; chosen by the mock stand-in, no model ran`;
  return `prompt word: ${word}; no proof checked, so nothing shows a model chose it`;
}

/** Basis points as a percentage, e.g. 15 -> "0.15%". 99_999 is the clamp (SPEC § 2.2). */
export function formatBps(bps: number): string {
  const pct = (bps / 100).toFixed(2);
  return bps >= 99_999 ? `${pct}% (clamped)` : `${pct}%`;
}

function groupThousands(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** A token amount in base units with its decimals, e.g. 1500000000000000000n, 18 -> "1.5". */
export function formatAmount(amount: bigint, decimals: number, maxFraction = 6): string {
  const s = formatUnits(amount, decimals);
  const [i, f = ''] = s.split('.');
  const frac = f.slice(0, maxFraction).replace(/0+$/, '');
  return frac ? `${groupThousands(i)}.${frac}` : groupThousands(i);
}

/** Seconds as "6d 23h 59m", "59m 59s" or "0s". Negative input is treated as 0. */
export function formatDuration(seconds: number | bigint): string {
  let s = Math.max(0, Math.floor(Number(seconds)));
  const d = Math.floor(s / 86_400);
  s -= d * 86_400;
  const h = Math.floor(s / 3_600);
  s -= h * 3_600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function formatGas(gas: bigint | undefined): string {
  return gas === undefined ? '' : groupThousands(gas.toString());
}

/** 0x1234...abcd */
export function shortHex(h: string, keep = 4): string {
  if (h.length <= 2 + keep * 2 + 1) return h;
  return `${h.slice(0, 2 + keep)}...${h.slice(-keep)}`;
}

/** A UTC time from a block timestamp, e.g. "2026-12-04 10:00:00 UTC". */
export function formatTimestamp(ts: number | bigint): string {
  const d = new Date(Number(ts) * 1000);
  return `${d.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

export type TimerKind = 'grace' | 'unlock' | 'none';

export interface Timer {
  kind: TimerKind;
  /** Seconds left at `now`; 0 once the deadline has passed. */
  left: number;
  deadline?: bigint;
  passed: boolean;
}

/**
 * The timer a row shows at chain time `now`: Pending counts down to the end of GRACE (then anyone may
 * escalate), Locked counts down to unlockAt (then anyone may finalize). SPEC § 2.2.
 */
export function timerOf(
  status: number,
  queuedAt: bigint | undefined,
  unlockAt: bigint | undefined,
  grace: bigint | undefined,
  now: bigint | undefined,
): Timer {
  if (now === undefined) return { kind: 'none', left: 0, passed: false };
  if (status === Status.Pending && queuedAt !== undefined && grace !== undefined) {
    const deadline = queuedAt + grace;
    // Verdicts are accepted while now <= queuedAt + GRACE; escalate needs now > queuedAt + GRACE.
    return { kind: 'grace', deadline, left: Math.max(0, Number(deadline - now)), passed: now > deadline };
  }
  if (status === Status.Locked && unlockAt !== undefined) {
    return { kind: 'unlock', deadline: unlockAt, left: Math.max(0, Number(unlockAt - now)), passed: now >= unlockAt };
  }
  return { kind: 'none', left: 0, passed: false };
}

export function timerText(t: Timer): string {
  if (t.kind === 'grace') return t.passed ? 'grace over: escalate' : `grace ${formatDuration(t.left)}`;
  if (t.kind === 'unlock') return t.passed ? 'unlocked: finalize' : `unlock in ${formatDuration(t.left)}`;
  return '';
}
