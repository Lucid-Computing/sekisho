// The page's model: everything the widget and the stage show, derived in one place from the chain (the feed
// and a few reads), the runs on record, the replay and the visit's pointer. The widget's writes are here too.
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { keccak256, toBytes, type Address, type Hex } from 'viem';
import type { WithdrawalRow } from '../lib/feed';
import { messageOf } from '../lib/chat';
import { capLine, isPreset, parseAmount, predictFeatures, presetFor, sameFeatures, type CapLine, type Preset } from '../lib/form';
import { chatOf, currentOf, footOf, stepOf, verifiedByProof, type ChatState, type FlowIn, type Foot, type Mode, type Step } from '../lib/flow';
import { formatAmount, routeInfo, Status, timerOf, Verdict, type Timer } from '../lib/format';
import { layoutOf, type Geo } from '../stage/layout';
import { useTopBarHeight } from './barHeight';
import { useActions } from '../state/actions';
import { useApp } from '../state/app';
import { useBlockTime, useChainNow } from '../state/clock';
import { useFeed } from '../state/feed';
import { useNumbers, type Numbers } from '../state/numbers';
import { useProver, type ProverState } from '../state/prover';
import { useRunFor, type RecordedRun } from '../state/recorded';
import { useRequestTokens } from '../state/request';
import { useSession } from '../state/session';
import { useWallet } from '../state/wallet';

/** The amount a fresh form holds when the record has no next withdrawal for this stack. */
const DEFAULT_AMOUNT = '20';
/** How long the replay of the run on record takes to bring the word. No model runs: this is a pause. */
const THINK_MS = 1150;

export const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export interface FormModel {
  text: string;
  setText(text: string): void;
  amount?: bigint;
  /** The next withdrawal on record for this stack, if the record has one. */
  preset?: Preset;
  /** The typed amount is the preset's: the request goes out with the record's recipient and hash. */
  onRecord: boolean;
  recipient?: Address;
  /** The recipient is the connected wallet. */
  toWallet: boolean;
  cap?: CapLine;
  tooMuch: boolean;
  /** The request is the one on record, but the gate would no longer write the recorded message for it. */
  stale: boolean;
  ok: boolean;
}

export interface PageModel {
  /** The chain has been read: the widget can show where things stand. */
  ready: boolean;
  /** The visit points at a withdrawal the feed has not read yet (just after a reload). */
  loading: boolean;
  canSend: boolean;
  canSandbox: boolean;
  connected: boolean;
  wallet?: Address;
  /** The user/withdrawer wallet drawn on the stage (stays user even while switched to council). */
  userWallet?: Address;
  mock: boolean;
  symbol: string;
  decimals: number;
  numbers: Numbers;
  now?: bigint;
  /** The latest block's timestamp: what the gate sees now. */
  blockTime?: bigint;
  row?: WithdrawalRow;
  replay: ProverState;
  mode: Mode;
  gate?: 'sending' | 'refused';
  flow: FlowIn;
  step: Step;
  chat: ChatState;
  foot: Foot | null;
  timer: Timer;
  run?: RecordedRun;
  /** The runs on record could not be read from the public chain: nothing is known about a reply. */
  runsFailed: boolean;
  reloadRuns(): void;
  /** The message the gate wrote for this withdrawal, decoded from its request. */
  message?: string;
  form: FormModel;
  /** The window's geometry: where the widget floats, and whether the stage is shown. */
  geo: Geo;
  /**
   * How the gate step shows a verdict the widget itself just sent and the gate verified:
   *   none   nothing to play: everything is simply there (after a reload, or a verdict sent elsewhere)
   *   wait   the gate has verified, the stage has not brought the seal to the door yet: still "Checking proof"
   *   ticks  the check list plays: one tick at a time, then Verified
   */
  reveal: 'none' | 'wait' | 'ticks';
  /** The stage is still playing what the gate or the council just did: the outcome line waits for it. */
  outcomeHeld: boolean;
  /** No stage plays along (it is dropped, or motion is reduced): the widget keeps its own time. */
  solo: boolean;
  stageEvent(kind: 'check' | 'settled', id: string): void;
  busy: boolean;
  error?: string;
  connect(): void;
  request(): Promise<void>;
  send(): void;
  chooseWord(v: number): void;
  prove(): void;
  proved(): void;
  submit(): Promise<void>;
  retry(): void;
  escalate(): Promise<void>;
  /** The council's two actions and anyone's finalize, for the widget's held withdrawal. */
  councilCancel(): Promise<void>;
  councilRelease(): Promise<void>;
  finalize(): Promise<void>;
  /** Advance the local chain clock past the active timer (grace or lock). */
  skipWait(): Promise<void>;
  startNew(): void;
}

const Ctx = createContext<PageModel | null>(null);

function randomL2Hash(): Hex {
  return keccak256(toBytes(`sekisho l2 tx ${Date.now()} ${Math.random()}`));
}

const NO_TIMER: Timer = { kind: 'none', left: 0, passed: false };

function onResize(fn: () => void) {
  window.addEventListener('resize', fn);
  return () => window.removeEventListener('resize', fn);
}
const windowSize = () => `${window.innerWidth}x${window.innerHeight}`;
/** How long the outcome line waits for the stage before it shows anyway, in ms. */
const STAGE_WAIT_MS = 12_000;

export function PageModelProvider({ children }: { children: ReactNode }) {
  const { cfg, devnet, canSandbox } = useApp();
  const feed = useFeed();
  const wallet = useWallet();
  const session = useSession();
  const prover = useProver();
  const actions = useActions();
  const now = useChainNow();
  const blockTime = useBlockTime();
  const holder = wallet.connected ? wallet.address : undefined;
  const userWallet = wallet.connected ? wallet.addresses?.user : undefined;
  const numbers = useNumbers(holder, userWallet);
  const d = cfg.deployment;
  const decimals = numbers.token?.decimals ?? 18;
  const symbol = numbers.token?.symbol ?? 'mWETH';
  const mock = feed.params !== undefined && !routeInfo(feed.params.currentRoute).proofChecked;
  const ready = feed.blockNumber !== undefined && feed.params !== undefined && numbers.vault !== undefined && numbers.token !== undefined;

  // ------------------------------------------------------------------ the widget's withdrawal
  const row = currentOf(session.current, feed.byId);
  const id = row?.id;
  const key = id?.toString() ?? '';
  const replay: ProverState = id !== undefined ? prover.of(id) : {};
  const { run, match, loading, failed: runsFailed, reload: reloadRuns } = useRunFor(id);
  const mode: Mode = feed.params === undefined ? 'loading' : mock ? 'mock' : loading || match === undefined ? 'loading' : run && match ? 'record' : 'none';
  const [gates, setGates] = useState<Record<string, 'sending' | 'refused'>>({});
  const gate = key ? gates[key] : undefined;
  // Whether a deadline has passed is the latest block's word; the seconds shown come from the running clock.
  const due = row ? timerOf(row.status, row.queuedAt, row.lock?.unlockAt, feed.params?.grace, blockTime) : NO_TIMER;
  const shown = now ?? blockTime;
  const timer: Timer = due.deadline === undefined || shown === undefined ? due : { ...due, left: due.passed ? 0 : Math.max(1, Number(due.deadline - shown) + (due.kind === 'grace' ? 1 : 0)) };
  const graceOver = timer.kind === 'grace' && timer.passed;
  const flow: FlowIn = { row, replay, mode, gate, graceOver };
  const step = stepOf(flow);
  const chat = chatOf(flow);
  const tokens = useRequestTokens(id, Verdict.Clean);
  const message = useMemo(() => (tokens ? messageOf(tokens) : undefined), [tokens]);

  // The run on record is replayed: its word comes after a pause. No model runs here.
  const setReplay = prover.set;
  useEffect(() => {
    if (id === undefined || step !== 2 || chat !== 'thinking' || !run) return;
    const t = window.setTimeout(() => setReplay(id, { sent: true, word: run.v }), reducedMotion() ? 0 : THINK_MS);
    return () => window.clearTimeout(t);
  }, [id, step, chat, run, setReplay]);

  // ------------------------------------------------------------------ in step with the stage
  const wh = useSyncExternalStore(onResize, windowSize);
  const top = useTopBarHeight();
  const geo = useMemo(() => {
    const [w, h] = wh.split('x').map(Number);
    return layoutOf(w, h, top);
  }, [wh, top]);
  const solo = !geo.stage || reducedMotion();
  // A write of the widget is expected to move its packet on the stage; the stage says when it has.
  const [awaiting, setAwaiting] = useState<Record<string, 'verdict' | 'move' | undefined>>({});
  const [notes, setNotes] = useState<Record<string, { check?: boolean; settled?: boolean }>>({});
  const expectStage = (k: string, what: 'verdict' | 'move' | undefined) => {
    setAwaiting((a) => ({ ...a, [k]: what }));
    setNotes((n) => ({ ...n, [k]: {} }));
  };
  const stageEvent = (kind: 'check' | 'settled', sid: string) => setNotes((n) => ({ ...n, [sid]: { ...n[sid], [kind]: true } }));
  const live = key !== '' && awaiting[key] !== undefined;
  const note = notes[key] ?? {};
  const settledRow = row !== undefined && row.status !== Status.Pending;
  const outcomeHeld = live && !solo && settledRow && !note.settled;
  // Only a verdict the widget just sent plays the check list; a council action leaves it as it stands.
  const reveal: PageModel['reveal'] = awaiting[key] !== 'verdict' || !row || !verifiedByProof(row) ? 'none' : !solo && !note.check && !note.settled ? 'wait' : 'ticks';
  // The stage never keeps the outcome for long: if it says nothing (a hidden tab does not draw), show it.
  useEffect(() => {
    if (!outcomeHeld || !key) return;
    const t = window.setTimeout(() => setNotes((n) => ({ ...n, [key]: { ...n[key], check: true, settled: true } })), STAGE_WAIT_MS);
    return () => window.clearTimeout(t);
  }, [outcomeHeld, key]);

  // ------------------------------------------------------------------ the form
  const nextId = BigInt(feed.rows.length) + 1n;
  const preset = feed.blockNumber !== undefined ? presetFor(d.gate, nextId) : undefined;
  const [text, setText] = useState('');
  const [filled, setFilled] = useState<string>();
  // The form starts on the next withdrawal on record, and moves to the one after it.
  const fillKey = feed.blockNumber === undefined || numbers.token === undefined ? undefined : `${nextId}:${preset?.amount ?? 'none'}`;
  if (fillKey !== undefined && fillKey !== filled) {
    setFilled(fillKey);
    setText(preset ? formatAmount(preset.amount, decimals) : DEFAULT_AMOUNT);
  }
  const amount = parseAmount(text, decimals);
  const onRecord = isPreset(preset, amount);
  const recipient = onRecord && preset ? preset.recipient : holder;
  const toWallet = recipient !== undefined && holder !== undefined && recipient.toLowerCase() === holder.toLowerCase();
  const cap = amount !== undefined && numbers.vault !== undefined && numbers.fastOutflow24h !== undefined && feed.params ? capLine(numbers.fastOutflow24h, amount, numbers.vault, feed.params.fastCapBps) : undefined;
  const tooMuch = amount !== undefined && numbers.vault !== undefined && amount > numbers.vault;
  const stale = useMemo(() => {
    if (!onRecord || !preset || amount === undefined || numbers.vault === undefined || now === undefined) return false;
    // The request would be mined in the next block: in the sandbox, the slot after the clock's.
    const would = predictFeatures({ rows: feed.rows, token: d.weth, tokenIndex: preset.tokenIndex, amount, recipient: preset.recipient, balance: numbers.vault, now });
    return !sameFeatures(would, preset.features);
  }, [onRecord, preset, amount, numbers.vault, now, feed.rows, d.weth]);
  const formOk = ready && amount !== undefined && !tooMuch && holder !== undefined;
  const form: FormModel = { text, setText, amount, preset, onRecord, recipient, toWallet, cap, tooMuch, stale, ok: formOk };

  // ------------------------------------------------------------------ the widget's writes
  const busy = actions.busy !== null;
  const { run: act, clear } = actions;
  const { setCurrent } = session;
  const errKey = id !== undefined ? `row:${key}` : 'request';
  const error = actions.errors[errKey];

  const connect = () => (cfg.net === 'sandbox' ? wallet.connect('user') : wallet.ask(true));
  const request = async () => {
    if (!devnet || !formOk || amount === undefined || !recipient) return;
    const l2 = onRecord && preset ? preset.l2 : randomL2Hash();
    await act('request', async () => {
      // The bridge's operator posts it, as on a rollup bridge. The widget follows the withdrawal the gate queued.
      const res = await devnet.requestWithdrawal(d.weth, amount, recipient, l2);
      setCurrent(res.id);
    });
  };
  const send = () => {
    if (id !== undefined && !replay.sent) setReplay(id, { ...replay, sent: true });
  };
  const chooseWord = (v: number) => {
    if (id !== undefined && mode === 'mock') setReplay(id, { word: v });
  };
  const prove = () => {
    if (id !== undefined && replay.word !== undefined && !replay.proved) setReplay(id, { ...replay, sent: true, proving: true });
  };
  const proved = () => {
    if (id !== undefined && replay.proving) setReplay(id, { ...replay, proving: false, proved: true });
  };
  const submit = async () => {
    if (!devnet || id === undefined || replay.word === undefined) return;
    if (mode !== 'mock' && !run) return;
    setGates((g) => ({ ...g, [key]: 'sending' }));
    expectStage(key, 'verdict');
    const ok = await act(`row:${key}`, () => (mode === 'mock' ? devnet.mockVerdict(id, replay.word!) : devnet.submitVerdict(id, run!.v, run!.proof)));
    if (!ok) expectStage(key, undefined);
    setGates((g) => {
      const next = { ...g };
      if (ok) delete next[key];
      else next[key] = 'refused';
      return next;
    });
  };
  const retry = () => {
    clear(`row:${key}`);
    setGates((g) => {
      const next = { ...g };
      delete next[key];
      return next;
    });
  };
  /** A write that moves the widget's packet on the stage: the outcome line waits until it has moved. */
  const moving = async (fn: (id: bigint) => Promise<unknown>) => {
    if (!devnet || id === undefined) return false;
    expectStage(key, 'move');
    const ok = await act(`row:${key}`, () => fn(id));
    if (!ok) expectStage(key, undefined);
    return ok;
  };
  const escalate = async () => {
    if (await moving((i) => devnet!.escalate(i))) retry();
  };
  const councilCancel = async () => {
    if (!wallet.connected || wallet.account !== 'council') return;
    await moving((i) => devnet!.cancel(i));
  };
  const councilRelease = async () => {
    if (!wallet.connected || wallet.account !== 'council') return;
    await moving((i) => devnet!.releaseEarly(i));
  };
  const finalize = async () => void (await moving((i) => devnet!.finalize(i)));
  const skipWait = async () => {
    if (!devnet || timer.kind === 'none' || timer.passed || timer.deadline === undefined) return;
    const target = timer.kind === 'grace' ? timer.deadline + 1n : timer.deadline;
    await act('clock', () => devnet.advanceTo(target));
  };
  const startNew = () => {
    if (wallet.connected && wallet.account === 'council') wallet.connect('user');
    setCurrent(null);
    setFilled(undefined);
  };

  // While the stage still plays what the gate did, the next withdrawal waits.
  const foot = footOf({ ...flow, canSend: devnet !== null, canSandbox, connected: wallet.connected, formOk, busy: busy || outcomeHeld || reveal === 'wait', graceLeft: timer.kind === 'grace' ? timer.left : 0 });

  const value: PageModel = {
    ready,
    loading: session.current !== null && row === undefined && feed.blockNumber === undefined,
    canSend: devnet !== null,
    canSandbox,
    connected: wallet.connected,
    wallet: holder,
    userWallet,
    mock,
    symbol,
    decimals,
    numbers,
    now,
    blockTime,
    row,
    replay,
    mode,
    gate,
    flow,
    step,
    chat,
    foot,
    timer,
    run: run && match ? run : undefined,
    runsFailed: runsFailed && !mock,
    reloadRuns,
    message,
    form,
    geo,
    reveal,
    outcomeHeld,
    solo,
    stageEvent,
    busy,
    error,
    connect,
    request,
    send,
    chooseWord,
    prove,
    proved,
    submit,
    retry,
    escalate,
    councilCancel,
    councilRelease,
    finalize,
    skipWait,
    startNew,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePage(): PageModel {
  const m = useContext(Ctx);
  if (!m) throw new Error('PageModelProvider missing');
  return m;
}
