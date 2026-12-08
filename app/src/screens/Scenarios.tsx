import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { useScenarioStore, type ScenarioRun } from '../state/scenarioStore';
import { continueD4, SCENARIO_TEXT, SCENARIOS, type D3Attempt, type ScenarioId, type ScenarioResult, type Step } from '../scenarios/scenarios';
import { formatGas, formatTimestamp } from '../lib/format';
import { CLAIM_FIELDS } from '../lib/claims';
import { ActionButton, Full, Hash, IdLink, Note } from '../components/common';
import type { Devnet } from '../devnet/devnet';

function StepList({ steps }: { steps: Step[] }) {
  return (
    <ol className="steps">
      {steps.map((s, i) => (
        <li key={i} className={s.ok ? 'ok' : 'bad'}>
          {s.text}
          {s.tx && (
            <span className="muted">
              {' '}
              <Hash value={s.tx} keep={4} />
              {s.gas !== undefined && ` ${formatGas(s.gas)} gas`}
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

function AttemptTable({ a }: { a: D3Attempt }) {
  return (
    <div className="attempt" data-testid={`d3-attempt-${a.key}`} data-refused={a.refused}>
      <h4>
        {a.title}: {a.refused ? 'refused on chain' : 'ACCEPTED'}
      </h4>
      <p>{a.explanation}</p>
      <p>
        Transaction <Hash value={a.tx.hash} keep={6} /> mined in block {a.tx.blockNumber.toString()} with status{' '}
        <strong data-testid={`d3-status-${a.key}`}>{a.tx.status}</strong>, {formatGas(a.tx.gasUsed)} gas. Gate error:{' '}
        <code data-testid={`d3-error-${a.key}`}>{a.error?.name ?? 'none'}</code>
      </p>
      <table className="compact">
        <thead>
          <tr>
            <th>Claim field</th>
            <th>Expected by the gate</th>
            <th>Bound by the stand-in proof</th>
          </tr>
        </thead>
        <tbody>
          {CLAIM_FIELDS.map((k) => {
            const differs = a.differingFields.includes(k);
            return (
              <tr key={k} className={differs ? 'differs' : ''}>
                <td>
                  {k}
                  {differs ? ' (differs)' : ''}
                </td>
                <td>
                  <Full value={String(a.expected[k])} />
                </td>
                <td>{a.attempted ? <Full value={String(a.attempted[k])} /> : <span className="muted">no valid proof</span>}</td>
              </tr>
            );
          })}
          <tr className={a.attemptedDigest ? 'differs' : ''}>
            <td>claim digest</td>
            <td>
              <Full value={a.expectedDigest} />
            </td>
            <td>{a.attemptedDigest ? <Full value={a.attemptedDigest} /> : <span className="muted">none</span>}</td>
          </tr>
        </tbody>
      </table>
      {a.requestRegions.length > 0 && <p>The two requests differ in: {a.requestRegions.join(', ')}.</p>}
    </div>
  );
}

function ResultView({ r }: { r: ScenarioResult }) {
  return (
    <div className={`result ${r.ok ? 'ok' : 'bad'}`}>
      <p data-testid="scenario-summary">{r.summary}</p>
      <p>
        Inspect:{' '}
        {r.ids.map((id) => (
          <span key={id.toString()}>
            <IdLink id={id} />{' '}
          </span>
        ))}
      </p>
      {r.attempts?.map((a) => <AttemptTable key={a.key} a={a} />)}
    </div>
  );
}

async function execute(
  id: ScenarioId,
  devnet: Devnet,
  update: (id: ScenarioId, f: (r: ScenarioRun) => ScenarioRun) => void,
  run: (dn: Devnet, log: (s: Step) => void) => Promise<ScenarioResult>,
  fresh: boolean,
) {
  update(id, (r) => ({ state: 'running', steps: fresh ? [] : r.steps, result: fresh ? undefined : r.result }));
  const log = (s: Step) => update(id, (r) => ({ ...r, steps: [...r.steps, s] }));
  try {
    const result = await run(devnet, log);
    update(id, (r) => ({ ...r, state: result.ok ? 'passed' : 'failed', result: { ...r.result, ...result, attempts: result.attempts ?? r.result?.attempts } }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    update(id, (r) => ({ ...r, state: 'failed', error: msg, steps: [...r.steps, { text: msg, ok: false }] }));
  }
}

export function ScenariosScreen() {
  const { devnet } = useApp();
  const feed = useFeed();
  const { runs, update } = useScenarioStore();
  const busy = Object.values(runs).some((r) => r?.state === 'running');

  if (!devnet) {
    return (
      <section>
        <h1>Scenarios</h1>
        <p className="muted">The scenario buttons drive the Anvil devnet (chain 31337) only.</p>
      </section>
    );
  }
  const mock = feed.params?.currentRoute === 'mock';
  return (
    <section>
      <h1>Scenarios</h1>
      <div className="box mock" data-testid="scenarios-mock-note">
        <strong>Mock stand-in for the prover.</strong> On this devnet the verdict step tells MockVerifier to accept the gate's own claim
        digest for the scenario's expected verdict, then submits it. No model runs and no proof is made or checked. Real proofs need the
        GPU session (milestone M3) and the SP1 wrap (M4).
        {!mock && feed.params && <p className="error">The current verifier route is "{feed.params.currentRoute}", not "mock": the stand-in cannot run.</p>}
      </div>
      <p>
        The scenarios share one devnet and run in order. D1's request hash equals its fixture only when D1 runs first on a fresh devnet
        (withdrawal 1). D4 moves the chain clock forward, so run it last.
      </p>
      {SCENARIOS.map((s) => {
        const run = runs[s.id] ?? { state: 'idle', steps: [] };
        return (
          <article className="card scenario" key={s.id} data-testid={`scenario-${s.id}`} data-state={run.state}>
            <h2>
              {s.id}. {s.title}
            </h2>
            <p>{SCENARIO_TEXT[s.id]}</p>
            <p>
              <strong>Expected:</strong> {s.expected}
            </p>
            <button className="primary" disabled={busy || !mock} data-testid={`run-${s.id}`} onClick={() => void execute(s.id, devnet, update, s.run, true).then(feed.refresh)}>
              {run.state === 'running' ? 'Running...' : `Run ${s.id}`}
            </button>{' '}
            <span className={`state state-${run.state}`} data-testid={`state-${s.id}`}>
              {run.state}
            </span>
            {s.id === 'D4' && run.result?.lockedId !== undefined && (
              <span>
                {' '}
                <button
                  disabled={busy}
                  data-testid="continue-D4"
                  onClick={() => {
                    const lockedId = run.result!.lockedId!;
                    void execute('D4', devnet, update, (dn, log) => continueD4(dn, log, lockedId), false).then(feed.refresh);
                  }}
                >
                  Skip the 7-day lock and finalize
                </button>
              </span>
            )}
            <StepList steps={run.steps} />
            {run.result && <ResultView r={run.result} />}
          </article>
        );
      })}
      <div className="card">
        <h2>Devnet clock</h2>
        <p>
          Chain time {feed.chainTime !== undefined ? formatTimestamp(feed.chainTime) : '...'}. These move Anvil's clock forward with
          evm_increaseTime and mine one block.
        </p>
        <ActionButton label="+1 hour" testId="advance-1h" run={() => devnet.advanceTime(3_600n)} disabled={busy} />{' '}
        <ActionButton label="+7 days" testId="advance-7d" run={() => devnet.advanceTime(7n * 86_400n)} disabled={busy} />
      </div>
      <Note>Gas: gasUsed from each transaction's receipt on this devnet, with MockVerifier (no proof check). Addresses: Anvil's public default accounts, Anvil only.</Note>
    </section>
  );
}
