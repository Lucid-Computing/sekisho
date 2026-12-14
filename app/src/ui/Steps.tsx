// What can be done to a withdrawal from its details page (screens/Inspector.tsx): its buttons, step by step.
// A withdrawal waits for a word from the model and a proof of it; then anyone may send the verdict, escalate,
// or finalize, and the council may cancel or release. The model and the prover are not run from here: a run
// on record is replayed, one click a step (src/state/recorded.ts). On the mock route a stand-in word is
// chosen by hand and no proof exists.
import { useState } from 'react';
import type { Hex } from 'viem';
import type { WithdrawalRow } from '../lib/feed';
import { promptWord, routeInfo, Status, timerOf, Verdict } from '../lib/format';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { useProver } from '../state/prover';
import { useRunFor, type RecordedRun } from '../state/recorded';
import { no } from '../page/bits';
import { ActionButton, Hash, LiveLinks } from './common';

/** A step that only takes time: it is not a transaction. */
function Wait({ label, busyLabel, ms, onDone, testId }: { label: string; busyLabel: string; ms: number; onDone: () => void; testId: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn small solid"
      disabled={busy}
      aria-busy={busy}
      data-testid={testId}
      onClick={() => {
        setBusy(true);
        const quick = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.setTimeout(
          () => {
            setBusy(false);
            onDone();
          },
          quick ? 0 : ms,
        );
      }}
    >
      {busy ? busyLabel : label}
      {busy && <i className="bar-wait" style={{ '--ms': `${ms}ms` } as React.CSSProperties} aria-hidden="true" />}
    </button>
  );
}

/** Whether the withdrawal can still take a verdict: pending, and inside the grace period. */
function useOpen(row: WithdrawalRow) {
  const feed = useFeed();
  const t = timerOf(row.status, row.queuedAt, row.lock?.unlockAt, feed.params?.grace, feed.chainTime);
  const mock = feed.params !== undefined && !routeInfo(feed.params.currentRoute).proofChecked;
  return { open: row.status === Status.Pending && !row.verdict && !(t.kind === 'grace' && t.passed), mock, t };
}

const stackOf = (r: RecordedRun) => r.stack.split('-').pop() ?? r.stack;

function flipOneByte(proof: Hex): Hex {
  const at = 2 + 2 * 40;
  const was = proof.slice(at, at + 2);
  return `${proof.slice(0, at)}${was === '00' ? '01' : '00'}${proof.slice(at + 2)}` as Hex;
}

/** Step 2: the model's word. */
export function ModelStep({ row }: { row: WithdrawalRow }) {
  const { devnet } = useApp();
  const prover = useProver();
  const { open, mock } = useOpen(row);
  const { run, match, loading } = useRunFor(row.id);
  if (!devnet || !open) return null;
  const st = prover.of(row.id);
  if (mock) {
    return (
      <div className="act" data-testid="step-model">
        <span className="lab">Stand-in</span>
        <span className="seg" role="group" aria-label="The stand-in's word">
          {[Verdict.Clean, Verdict.Suspicious].map((v) => (
            <button key={v} type="button" aria-pressed={st.word === v} onClick={() => prover.set(row.id, { word: v })} data-testid={`word-${promptWord(v)}`}>
              {promptWord(v)}
            </button>
          ))}
        </span>
      </div>
    );
  }
  if (loading || match === undefined) return <div className="act lab">Looking for a run on record</div>;
  if (!run || !match) {
    return (
      <div className="act" data-testid="step-model">
        <span className="lab" data-testid="no-run">
          No run on record for this request
        </span>
      </div>
    );
  }
  if (st.word === undefined) {
    return (
      <div className="act" data-testid="step-model">
        <Wait label="Run Maverick" busyLabel="Reading 1,024 tokens" ms={1500} onDone={() => prover.set(row.id, { word: run.v })} testId="run-model" />
        <span className="lab">replays the run on record</span>
      </div>
    );
  }
  return (
    <div className="act" data-testid="step-model">
      <b className="word" data-testid="model-word">
        {promptWord(st.word)}
      </b>
      <span className="lab">
        run on record,{' '}
        <LiveLinks>
          <Hash value={run.tx} keep={4} kind="tx" />
        </LiveLinks>
      </span>
    </div>
  );
}

/** Step 3: the proof, and the verdict transaction. */
export function ProofStep({ row }: { row: WithdrawalRow }) {
  const { devnet } = useApp();
  const prover = useProver();
  const { open, mock } = useOpen(row);
  const { run, match, others } = useRunFor(row.id);
  if (!devnet || !open) return null;
  const st = prover.of(row.id);
  const id = row.id;

  if (mock) {
    if (st.word === undefined) return null;
    return (
      <div className="act" data-testid="step-proof">
        <ActionButton label="Submit verdict" kind="primary" testId="submit-verdict" run={() => devnet.mockVerdict(id, st.word!)} done={`${no(id)}: ${promptWord(st.word)} accepted. No proof was checked.`} />
        <span className="lab">MockVerifier checks no proof</span>
      </div>
    );
  }

  const mine = run && match ? run : undefined;
  const attempt = (v: number, proof: Hex) => async () => {
    const res = await devnet.attemptVerdict(id, v, proof);
    return res.tx.status === 'reverted' ? `Refused: ${res.error?.name ?? 'reverted'}. Nothing moved.` : `${no(id)}: ${promptWord(v)} accepted.`;
  };
  const tries: { key: string; label: string; v: number; proof: Hex }[] = [];
  if (mine && st.proved) {
    const other = mine.v === Verdict.Clean ? Verdict.Suspicious : Verdict.Clean;
    tries.push({ key: 'word', label: `as ${promptWord(other)}`, v: other, proof: mine.proof });
    tries.push({ key: 'flip', label: 'one byte flipped', v: mine.v, proof: flipOneByte(mine.proof) });
  }
  for (const r of others) tries.push({ key: `${stackOf(r)}-${r.id}`, label: `proof of ${stackOf(r)} ${no(r.id)}`, v: r.v, proof: r.proof });

  return (
    <>
      {mine && st.word !== undefined && !st.proved && (
        <div className="act" data-testid="step-proof">
          <Wait label="Prove" busyLabel="Proving" ms={1800} onDone={() => prover.set(id, { ...st, proved: true })} testId="prove" />
          <span className="lab">brings the proof on record</span>
        </div>
      )}
      {mine && st.proved && (
        <div className="act" data-testid="step-proof">
          <ActionButton label="Submit verdict" kind="primary" testId="submit-verdict" run={() => devnet.submitVerdict(id, mine.v, mine.proof)} done={`${no(id)}: ${promptWord(mine.v)}, verified by proof.`} />
          <span className="lab">
            {(mine.proof.length - 2) / 2} bytes, SP1 Groth16
          </span>
        </div>
      )}
      {tries.length > 0 && (
        <div className="act tries" data-testid="tries">
          <span className="lab">Or send</span>
          {tries.map((t) => (
            <ActionButton key={t.key} label={t.label} testId={`try-${t.key}`} run={attempt(t.v, t.proof)} />
          ))}
        </div>
      )}
    </>
  );
}

/** Step 4: what the gate lets anyone, and the council, do now. */
export function GateStep({ row }: { row: WithdrawalRow }) {
  const { devnet, cfg } = useApp();
  const { t } = useOpen(row);
  if (!devnet || (row.status !== Status.Pending && row.status !== Status.Locked)) return null;
  const id = row.id;
  const waiting = (t.kind === 'grace' || t.kind === 'unlock') && !t.passed && t.deadline !== undefined;
  return (
    <div className="act" data-testid="step-gate">
      {waiting && (
        <ActionButton
          label={t.kind === 'grace' ? 'Skip the hour' : 'Skip the lock'}
          by="none"
          testId="skip-wait"
          run={() => devnet.advanceTo(t.deadline! + 1n)}
          done={cfg.net === 'sandbox' ? 'The sandbox clock moved forward.' : 'The devnet clock moved forward.'}
        />
      )}
      {t.kind === 'grace' && t.passed && <ActionButton label="Escalate" kind="primary" testId={`escalate-${id}`} run={() => devnet.escalate(id)} done={`${no(id)} escalated: held.`} />}
      {t.kind === 'unlock' && t.passed && <ActionButton label="Finalize" kind="primary" testId={`finalize-${id}`} run={() => devnet.finalize(id)} done={`${no(id)} finalized: released.`} />}
      <span className="lab">Council</span>
      <ActionButton label="Cancel" by="council" testId={`cancel-${id}`} run={() => devnet.cancel(id)} done={`${no(id)} cancelled by council. Its funds stay in the vault.`} />
      {row.status === Status.Locked && <ActionButton label="Release" by="council" testId={`release-${id}`} run={() => devnet.releaseEarly(id)} done={`${no(id)} released by council.`} />}
    </div>
  );
}
