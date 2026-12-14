// Runs. On a public chain: the record of what was run there, transaction by transaction
// (deployments/<name>.txs.json). On the Anvil devnet: buttons that run D1 to D4 against the mock route.
import { useState } from 'react';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { useScenarioStore, type ScenarioRun } from '../state/scenarioStore';
import { continueD4, SCENARIO_TEXT, SCENARIOS, type D3Attempt, type ScenarioId, type ScenarioResult, type Step } from '../scenarios/scenarios';
import { formatGas, formatTimestamp } from '../lib/format';
import { chainName } from '../lib/explorer';
import { CLAIM_FIELDS } from '../lib/claims';
import type { TxRecord, TxRecordEntry } from '../config';
import { ActionButton, Block, Explorer, Full, Hash, IdLink, LiveLinks, More, Note, ScreenHead, State, type StateKind } from '../ui/common';
import type { Devnet } from '../devnet/devnet';

function StepList({ steps }: { steps: Step[] }) {
  return (
    <ol className="steps">
      {steps.map((s, i) => (
        <li key={i} className={s.ok ? 'ok' : 'bad'}>
          <span>
            {s.text}
            {s.tx && (
              <span className="muted">
                {' '}
                <Hash value={s.tx} keep={4} kind="tx" />
                {s.gas !== undefined && ` ${formatGas(s.gas)} gas`}
              </span>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** One refused submission of D3: what it tried, and the gate's answer. The claim fields are one step down. */
function Attempt({ a }: { a: D3Attempt }) {
  return (
    <div className="attempt" data-testid={`d3-attempt-${a.key}`} data-refused={a.refused}>
      <div className="attempt-head">
        <h3>{a.title}</h3>
        <State kind={a.refused ? 'done' : 'failed'}>{a.refused ? 'refused on chain' : 'ACCEPTED'}</State>
      </div>
      <p>
        Gate error <code data-testid={`d3-error-${a.key}`}>{a.error?.name ?? 'none'}</code>, transaction <Hash value={a.tx.hash} keep={4} kind="tx" />{' '}
        <b data-testid={`d3-status-${a.key}`}>{a.tx.status}</b> in block {a.tx.blockNumber.toString()}, {formatGas(a.tx.gasUsed)} gas.
      </p>
      <More plain title="Why the gate refuses it">
        <p>{a.explanation}</p>
        {a.requestRegions.length > 0 && <p>The two requests differ in: {a.requestRegions.join(', ')}.</p>}
        <div className="scroll-x">
          <table className="record keep">
            <thead>
              <tr>
                <th scope="col">Claim field</th>
                <th scope="col">Expected by the gate</th>
                <th scope="col">Bound by the stand-in proof</th>
              </tr>
            </thead>
            <tbody>
              {CLAIM_FIELDS.map((k) => {
                const differs = a.differingFields.includes(k);
                return (
                  <tr key={k} className={differs ? 'differs' : ''}>
                    <th scope="row">
                      {k}
                      {differs ? ' (differs)' : ''}
                    </th>
                    <td>
                      <Full value={String(a.expected[k])} />
                    </td>
                    <td>{a.attempted ? <Full value={String(a.attempted[k])} /> : <span className="muted">no valid proof</span>}</td>
                  </tr>
                );
              })}
              <tr className={a.attemptedDigest ? 'differs' : ''}>
                <th scope="row">claim digest</th>
                <td>
                  <Full value={a.expectedDigest} />
                </td>
                <td>{a.attemptedDigest ? <Full value={a.attemptedDigest} /> : <span className="muted">none</span>}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </More>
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

const SETUP = /^(deploy|mint|approve|deposit)\b/i;

const RUN_STATE: Record<ScenarioRun['state'], StateKind> = { idle: 'idle', running: 'pending', passed: 'done', failed: 'failed' };

function Records({ records, stack }: { records: TxRecord[]; stack: string }) {
  const { cfg } = useApp();
  const first = records.find((r) => r.name === stack) ?? records[0];
  const [name, setName] = useState(first?.name);
  const record = records.find((r) => r.name === name) ?? first;
  if (!record) {
    return (
      <div className="empty">
        <p className="lead">No recorded run for this deployment.</p>
      </div>
    );
  }
  const reverted = record.entries.filter((e) => e.status === 'reverted').length;
  const gas = record.entries.reduce((sum, e) => sum + e.gasUsed, 0);
  // Deploying and funding the stack is setup; what the gate did with withdrawals is the run.
  const setup = record.entries.filter((e) => SETUP.test(e.step));
  const run = record.entries.filter((e) => !SETUP.test(e.step));
  const table = (entries: TxRecordEntry[], testId?: string) => (
    <div className="scroll-x">
      <table className="record" data-testid={testId}>
        <thead>
          <tr>
            <th scope="col">Step</th>
            <th scope="col">Transaction</th>
            <th scope="col">Block</th>
            <th scope="col" className="n">
              Gas used
            </th>
            <th scope="col">Result</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e, i) => (
            <tr key={`${e.tx}-${i}`}>
              <th scope="row">{e.step}</th>
              <td data-label="Transaction">
                <Hash value={e.tx} keep={8} kind="tx" />
              </td>
              <td className="v" data-label="Block">
                <Explorer kind="block" value={String(e.block)}>
                  {e.block}
                </Explorer>
              </td>
              <td className="n" data-label="Gas used">
                {formatGas(BigInt(e.gasUsed))}
              </td>
              <td className="s">{e.status === 'reverted' ? <State kind="held">Refused</State> : <State kind="idle">Mined</State>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <Block
      label="The record"
      aside={
        <>
          <b>{record.entries.length}</b> transactions
          <br />
          <b>{reverted}</b> refused
          <br />
          <b>{formatGas(BigInt(gas))}</b> gas
        </>
      }
    >
      <div className="toolbar">
        <div className="seg" role="group" aria-label="Recorded runs on this chain">
          {records.map((r) => (
            <button key={r.name} type="button" aria-pressed={r.name === record.name} onClick={() => setName(r.name)}>
              {r.name}
              <small>{r.entries.length}</small>
            </button>
          ))}
        </div>
      </div>
      {run.length > 0 ? table(run, 'record-table') : <p className="say">This record holds setup only.</p>}
      {setup.length > 0 && (
        <More plain title={`Setup: the ${setup.length} transactions that deployed and funded the stack`}>
          {table(setup)}
        </More>
      )}
      <Note>
        deployments/{record.name}.txs.json, written by the script that sent each transaction on {chainName(cfg.deployment.chainId)}: step, hash, block and gasUsed from the
        receipt. Refused: the transaction was mined and reverted, so nothing changed.
      </Note>
    </Block>
  );
}

export function ScenariosScreen() {
  const { cfg, devnet } = useApp();
  const feed = useFeed();
  const { runs, update } = useScenarioStore();
  const busy = Object.values(runs).some((r) => r?.state === 'running');

  // The scenario buttons drive the devnet's mock route. Anywhere else this screen is the record of the public runs.
  if (!devnet || cfg.net === 'sandbox') {
    return (
      <LiveLinks>
      <section>
        <ScreenHead name="Runs" title={`What ran on ${chainName(cfg.deployment.chainId)}`}>
          Every transaction of the runs, as their scripts recorded them. A refused one is the gate rejecting a proof that is not the withdrawal's own.
        </ScreenHead>
        <Records records={cfg.records} stack={cfg.stack} />
        <Block label="The four scenarios">
          <ul className="list">
            {SCENARIOS.map((s) => (
              <li className="split" key={s.id}>
                <span className="lab">
                  <b>{s.id}</b> · {s.title}
                </span>
                <p className="say">{s.expected}</p>
              </li>
            ))}
          </ul>
        </Block>
      </section>
      </LiveLinks>
    );
  }

  const mock = feed.params?.currentRoute === 'mock';
  return (
    <section>
      <ScreenHead name="Runs" title="Four scenarios" tags={<span className="tag">Mock stand-in</span>}>
        Run them in order on a fresh devnet. D4 moves the chain clock forward, so it goes last.
      </ScreenHead>
      <p className="note" data-testid="scenarios-mock-note" style={{ marginBottom: 'var(--s5)' }}>
        <b>Mock stand-in for the prover</b>
        On this devnet the verdict step tells MockVerifier to accept the gate's own claim digest for the scenario's expected verdict, then submits it. No model runs and no
        proof is made or checked. Real proofs need the GPU session (milestone M3) and the SP1 wrap (M4).
      </p>
      {!mock && feed.params && (
        <p className="msg" role="alert">
          The current verifier route is "{feed.params.currentRoute}", not "mock": the stand-in cannot run.
        </p>
      )}

      <div>
        {SCENARIOS.map((s) => {
          const run = runs[s.id] ?? { state: 'idle', steps: [] };
          const r = run.result;
          return (
            <article className="scenario" key={s.id} data-testid={`scenario-${s.id}`} data-state={run.state}>
              <div className="scenario-id">
                <p className="val">{s.id}</p>
                <State kind={RUN_STATE[run.state]}>
                  <span data-testid={`state-${s.id}`}>{run.state}</span>
                </State>
              </div>
              <div className="scenario-body">
                <h2>{s.title}</h2>
                <p className="say">{s.expected}</p>
                <div className="cluster">
                  <button
                    type="button"
                    className="btn small solid"
                    disabled={busy || !mock}
                    data-testid={`run-${s.id}`}
                    onClick={() => void execute(s.id, devnet, update, s.run, true).then(feed.refresh)}
                  >
                    {run.state === 'running' ? 'Running...' : `Run ${s.id}`}
                  </button>
                  {s.id === 'D4' && r?.lockedId !== undefined && (
                    <button
                      type="button"
                      className="btn small"
                      disabled={busy}
                      data-testid="continue-D4"
                      onClick={() => {
                        const lockedId = r.lockedId!;
                        void execute('D4', devnet, update, (dn, log) => continueD4(dn, log, lockedId), false).then(feed.refresh);
                      }}
                    >
                      Skip the 7-day lock and finalize
                    </button>
                  )}
                </div>
                {r && (
                  <p data-testid="scenario-summary">
                    <b>{r.summary}</b>{' '}
                    {r.ids.map((id) => (
                      <span key={id.toString()}>
                        <IdLink id={id} />{' '}
                      </span>
                    ))}
                  </p>
                )}
                {r?.attempts?.map((a) => <Attempt key={a.key} a={a} />)}
                <More plain title="What it does" open={run.state === 'idle' ? undefined : false}>
                  <p>{SCENARIO_TEXT[s.id]}</p>
                </More>
                {run.steps.length > 0 && (
                  <More plain title={`The ${run.steps.length} steps`} open={run.state === 'running' || run.state === 'failed'}>
                    <StepList steps={run.steps} />
                  </More>
                )}
              </div>
            </article>
          );
        })}
      </div>

      <Block label="Devnet clock" aside={`Chain time ${feed.chainTime !== undefined ? formatTimestamp(feed.chainTime) : '...'}`}>
        <div className="cluster">
          <ActionButton label="+1 hour" by="none" testId="advance-1h" run={() => devnet.advanceTime(3_600n)} disabled={busy} done="The devnet clock moved one hour forward." />
          <ActionButton label="+7 days" by="none" testId="advance-7d" run={() => devnet.advanceTime(7n * 86_400n)} disabled={busy} done="The devnet clock moved seven days forward." />
        </div>
        <Note>
          evm_increaseTime, then one mined block. Gas: gasUsed from each transaction's receipt on this devnet, with MockVerifier (no proof check). Addresses: Anvil's public
          default accounts, Anvil only.
        </Note>
      </Block>
    </section>
  );
}
