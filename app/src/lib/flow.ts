// Where a withdrawal stands in the widget's four steps (Request, Maverick, Proof, Gate), and what the one
// button at its foot does. Everything is derived: from the chain (the feed's row), from the replay of the
// run on record (state/prover.tsx) and from the transaction in flight. Nothing is kept here, so a reload
// lands on the same step. Pure functions, unit-tested.
import type { WithdrawalRow } from './feed';
import { routeInfo, Status, Verdict } from './format';

/**
 * How a pending withdrawal can get its word:
 *   record   a run on record answers, and the gate asks for the very claim that run proved
 *   none     no reply on record for this request: the gate's slow path is the only way on
 *   mock     the mock route (Anvil): a stand-in's word is chosen by hand, no model runs, no proof exists
 *   loading  not known yet
 */
export type Mode = 'record' | 'none' | 'mock' | 'loading';

export type Step = 1 | 2 | 3 | 4;

/** What the replay holds for a withdrawal (state/prover.tsx). */
export interface Replay {
  sent?: boolean;
  word?: number;
  proving?: boolean;
  proved?: boolean;
}

export type Row = Pick<WithdrawalRow, 'status' | 'verdict' | 'lock' | 'release' | 'cancel'>;

export interface FlowIn {
  /** The widget's withdrawal; undefined for the form of a new one. */
  row?: Row;
  replay: Replay;
  mode: Mode;
  /** The verdict transaction is being sent, or the gate refused the last one. */
  gate?: 'sending' | 'refused';
  /** The grace period is over: the gate takes no verdict now, anyone may escalate. */
  graceOver: boolean;
}

/** The step the widget shows. */
export function stepOf(f: FlowIn): Step {
  const { row, replay, mode } = f;
  if (!row) return 1;
  if (row.status !== Status.Pending || row.verdict) return 4;
  if (f.gate) return 4;
  if (mode === 'record' && replay.word !== undefined && (replay.proving || replay.proved)) return 3;
  if (mode === 'mock' && replay.word !== undefined) return 3;
  return 2;
}

/**
 * What the chat shows at step 2:
 *   compose   the message is in the composer, not sent
 *   thinking  sent, the run on record is being replayed
 *   answered  the recorded word is in
 *   silent    sent, and no reply is on record for this message
 *   standin   the mock route: no chat, the stand-in's word is chosen by hand
 *   loading   the run on record is still being looked for
 */
export type ChatState = 'compose' | 'thinking' | 'answered' | 'silent' | 'standin' | 'loading';

export function chatOf(f: Pick<FlowIn, 'replay' | 'mode'>): ChatState {
  const { replay, mode } = f;
  if (mode === 'mock') return 'standin';
  if (mode === 'record' && replay.word !== undefined) return 'answered';
  if (!replay.sent) return 'compose';
  if (mode === 'loading') return 'loading';
  return mode === 'record' ? 'thinking' : 'silent';
}

export type FootAction = 'connect' | 'sandbox' | 'request' | 'prove' | 'submit' | 'escalate' | 'retry' | 'new';

export interface Foot {
  label: string;
  action: FootAction;
  disabled: boolean;
  /** Seconds until the button is due, shown in its label while it waits. */
  wait?: number;
}

export interface FootIn extends FlowIn {
  /** A wallet can send here (the sandbox or the devnet). False on a public chain. */
  canSend: boolean;
  /** The stack can open as a sandbox. */
  canSandbox: boolean;
  connected: boolean;
  /** The form holds a request that can be sent. */
  formOk: boolean;
  /** A transaction of the widget is in flight. */
  busy: boolean;
  /** Seconds of grace left. */
  graceLeft: number;
}

/** The one button at the foot of the widget, or null when the step's own control moves the flow (the send arrow). */
export function footOf(f: FootIn): Foot | null {
  const step = stepOf(f);
  if (step === 1) {
    if (!f.canSend) return { label: f.canSandbox ? 'Open the sandbox' : 'Read only', action: 'sandbox', disabled: !f.canSandbox };
    if (!f.connected) return { label: 'Connect wallet', action: 'connect', disabled: false };
    return { label: 'Request withdrawal', action: 'request', disabled: !f.formOk || f.busy };
  }
  if (step === 4) {
    if (f.gate === 'refused') return f.graceOver ? { label: 'Escalate', action: 'escalate', disabled: f.busy } : { label: 'Back to the proof', action: 'retry', disabled: f.busy };
    const ended = f.row !== undefined && f.row.status !== Status.Pending;
    return { label: 'New withdrawal', action: 'new', disabled: !ended || f.busy };
  }
  // A pending withdrawal past its grace period takes no verdict: whatever was replayed, the way on is escalate.
  if (f.graceOver) return { label: 'Escalate', action: 'escalate', disabled: f.busy || !f.canSend };
  if (step === 3) {
    const flag = f.replay.word === Verdict.Suspicious;
    const ready = f.mode === 'mock' || f.replay.proved === true;
    return { label: flag ? 'Submit to gate' : 'Withdraw', action: 'submit', disabled: !ready || f.busy };
  }
  const chat = chatOf(f);
  if (chat === 'compose' || chat === 'standin' || chat === 'loading') return null;
  if (chat === 'silent') return { label: 'Escalate', action: 'escalate', disabled: true, wait: f.graceLeft };
  return { label: 'Prove this reply', action: 'prove', disabled: chat !== 'answered' || f.busy };
}

/** How a withdrawal ended, or stands, at the gate. */
export type Outcome =
  | { kind: 'pending' }
  | { kind: 'released'; path: string }
  | { kind: 'held'; reason: string; unlockAt: bigint }
  | { kind: 'cancelled'; wasHeld: boolean };

export function outcomeOf(row: Row): Outcome {
  if (row.status === Status.Released) return { kind: 'released', path: row.release?.path ?? '' };
  if (row.status === Status.Locked) return { kind: 'held', reason: row.lock?.reason ?? '', unlockAt: row.lock?.unlockAt ?? 0n };
  if (row.status === Status.Cancelled) return { kind: 'cancelled', wasHeld: row.lock !== undefined };
  return { kind: 'pending' };
}

/** Whether the gate acted on a verdict it accepted with a proof: the only thing shown in yellow. */
export function verifiedByProof(row: Pick<WithdrawalRow, 'verdict'>): boolean {
  return row.verdict !== undefined && routeInfo(row.verdict.route).proofChecked;
}

/** The withdrawal the widget works on: the visit's pointer, once the feed has that row. */
export function currentOf<R>(pointer: bigint | null, byId: ReadonlyMap<bigint, R>): R | undefined {
  return pointer === null ? undefined : byId.get(pointer);
}

/** What the gate lets be done to a withdrawal now, by anyone and by the council (SPEC § 2.2, state machine). */
export interface Allowed {
  cancel: boolean;
  releaseEarly: boolean;
  escalate: boolean;
  finalize: boolean;
}

export function allowedOf(row: Row & Pick<WithdrawalRow, 'queuedAt'>, now: bigint | undefined, grace: bigint | undefined): Allowed {
  const pending = row.status === Status.Pending;
  const locked = row.status === Status.Locked;
  return {
    cancel: pending || locked,
    releaseEarly: locked,
    escalate: pending && now !== undefined && grace !== undefined && row.queuedAt !== undefined && now > row.queuedAt + grace,
    finalize: locked && now !== undefined && row.lock !== undefined && now >= row.lock.unlockAt,
  };
}
