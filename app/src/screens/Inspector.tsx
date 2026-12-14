// The details of one withdrawal (#/pass/<id>). On the surface: the withdrawal as one line, then its four steps
// (queued, model, proof, gate) with the buttons that move it on. One step down, behind disclosures: the trial
// of forging its request, what the model read, the claim, the checks the browser can redo, the epoch, and what
// a proof shows and does not show.
import { useMemo, useState, type ReactNode } from 'react';
import type { Hex } from 'viem';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { useRequest, type LoadedRequest } from '../state/request';
import { formatAmount, formatBps, formatTimestamp, promptWord, proofStatus, routeInfo, shortHex, Status, timerOf, Verdict, verdictName, verdictWordText } from '../lib/format';
import { claimDigest } from '../lib/claims';
import { requestHashOfTokens } from '../lib/requestFile';
import { decodeRequest, decodeToken, isDraft, segmentRequest, TEMPLATE, unknownIds, type DecodedRequest, type Segment } from '../lib/template';
import { fixtureFor } from '../lib/fixtures';
import { Block, Explorer, Full, More, Note, RouteState, ScreenHead, State, StatusState, Tx } from '../ui/common';
import { no } from '../page/bits';
import { Pass, Seal, TimerCell } from '../ui/Pass';
import { GateStep, ModelStep, ProofStep } from '../ui/Steps';
import { EpochFields } from '../ui/Epoch';
import { RequestSquare } from '../ui/RequestSquare';
import { cellInfo, changedToken, type CellInfo, type SquareModel } from '../figures/requestSquare';

type Range = [number, number];

function kindLabel(c: CellInfo): string {
  switch (c.kind) {
    case 'template':
      return 'fixed prompt';
    case 'field':
    case 'name':
      return `field ${c.field}`;
    case 'verdict':
      return 'verdict at P';
    case 'end':
      return 'end token';
    case 'domain':
      return `domain separator, ${c.field}`;
    default:
      return 'padding';
  }
}

function SegmentView({ s, lit, mark, setMark }: { s: Segment; lit: boolean; mark: Range | null; setMark: (r: Range | null) => void }) {
  if (s.kind === 'filler') {
    return (
      <span className="tok k-filler" title={`positions ${s.start} to ${s.end - 1}`}>
        [padding: token {TEMPLATE.fillerId} x {s.end - s.start}]
      </span>
    );
  }
  if (s.kind === 'text') {
    const parts = s.text.split(/(<\|[a-z_]+\|>)/g);
    return (
      <>
        {parts.map((p, i) =>
          /^<\|[a-z_]+\|>$/.test(p) ? (
            <span key={i} className="tok k-special">
              {p}
            </span>
          ) : (
            <span key={i}>{p}</span>
          ),
        )}
      </>
    );
  }
  const label = s.kind === 'verdict' ? 'verdict at P' : s.kind === 'end' ? 'end token' : s.field;
  const on = mark !== null && mark[0] === s.start && mark[1] === s.end - 1;
  return (
    <span
      className={`tok k-${s.kind}${s.kind === 'verdict' && lit ? ' lit' : ''}`}
      title={`${label}, positions ${s.start} to ${s.end - 1}`}
      data-testid={`seg-${s.field ?? s.kind}`}
      data-on={on}
      onPointerEnter={() => setMark([s.start, s.end - 1])}
      onPointerLeave={() => setMark(null)}
    >
      {s.text}
    </span>
  );
}

function Check({ ok, children, testId }: { ok: boolean; children: ReactNode; testId?: string }) {
  return (
    <li data-testid={testId} data-ok={ok}>
      <State kind={ok ? 'verified' : 'failed'}>{ok ? 'Holds' : 'Differs'}</State>
      <span>{children}</span>
    </li>
  );
}

function RequestChecks({ data, dec }: { data: LoadedRequest; dec: DecodedRequest }) {
  const { cfg } = useApp();
  const d = cfg.deployment;
  const browserHash = requestHashOfTokens(data.tokens);
  const browserDigest = claimDigest({
    modelId: data.epoch.modelId,
    configHash: data.epoch.configHash,
    requestHash: data.requestHash,
    policy: data.epoch.policy,
  });
  const f = data.features;
  const unknown = unknownIds(data.tokens);
  return (
    <ul className="checks" data-testid="request-checks">
      <Check ok={browserHash === data.requestHash} testId="check-request-hash">
        keccak256 of the request file built in the browser from requestOf equals requestHashOf
      </Check>
      <Check ok={browserDigest === data.claimDigest} testId="check-claim-digest">
        the claim digest recomputed in the browser equals claimDigestOf
      </Check>
      <Check ok={dec.templateMismatches.length === 0 && data.epoch.templateHash === TEMPLATE.templateHash}>
        the fixed template tokens equal fixtures/template/template.json, and the epoch pins its template hash
      </Check>
      <Check ok={unknown.length === 0}>every token id is in vocab_subset.json{unknown.length ? ` (unknown: ${unknown.join(', ')})` : ''}</Check>
      <Check
        ok={
          dec.tokenIndex === f.tokenIndex &&
          dec.amountBps === f.amountBps &&
          dec.outflow1hBps === f.outflow1hBps &&
          dec.outflow24hBps === f.outflow24hBps &&
          dec.count1h === f.count1h &&
          dec.newRecipient === f.newRecipient
        }
        testId="check-features"
      >
        the feature fields in the prompt equal the features the gate stored at queue time
      </Check>
      <Check ok={dec.verdict === verdictName(data.v) && dec.endOk} testId="check-verdict">
        the token at P is {promptWord(data.v)} and the end token follows it
      </Check>
      <Check ok={dec.chainId === BigInt(d.chainId) && dec.gate === d.gate.toLowerCase() && dec.withdrawalId === data.id} testId="check-domain">
        the domain separator names chain {dec.chainId.toString()}, gate 0x...{dec.gate.slice(-6)} and withdrawal {dec.withdrawalId.toString()}
      </Check>
      <Check ok={dec.fillerMismatches === 0}>
        padding is token {TEMPLATE.fillerId} to position {TEMPLATE.T - 1}
      </Check>
    </ul>
  );
}

function FieldsTable({ data, dec, setMark }: { data: LoadedRequest; dec: DecodedRequest; setMark: (r: Range | null) => void }) {
  const rows: [string, string, string][] = [
    ['tokenName', dec.tokenName, TEMPLATE.tokenNames.find((n) => n.index === data.features.tokenIndex)?.name ?? '?'],
    ['tokenIndex', String(dec.tokenIndex), String(data.features.tokenIndex)],
    ['amountBps', `${dec.amountBps} (${formatBps(dec.amountBps)})`, String(data.features.amountBps)],
    ['outflow1hBps', `${dec.outflow1hBps} (${formatBps(dec.outflow1hBps)})`, String(data.features.outflow1hBps)],
    ['outflow24hBps', `${dec.outflow24hBps} (${formatBps(dec.outflow24hBps)})`, String(data.features.outflow24hBps)],
    ['count1h', String(dec.count1h), String(data.features.count1h)],
    ['newRecipient', dec.newRecipient ? '1' : '0', data.features.newRecipient ? '1' : '0'],
  ];
  return (
    <div className="scroll-x">
      <table className="record dense keep" data-testid="fields-table">
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col" className="wide-only">
              Positions
            </th>
            <th scope="col">In the prompt</th>
            <th scope="col">Stored by the gate</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, inPrompt, stored]) => {
            const slot = TEMPLATE.fields[name as keyof typeof TEMPLATE.fields];
            const range: Range = [slot.position, slot.position + slot.width - 1];
            return (
              <tr key={name} onPointerEnter={() => setMark(range)} onPointerLeave={() => setMark(null)}>
                <th scope="row">
                  {name}
                </th>
                <td className="v wide-only" data-label="Positions">
                  {range[0]} to {range[1]}
                </td>
                <td className="v" data-label="In the prompt">
                  {inPrompt}
                </td>
                <td className="v" data-label="Stored by the gate">
                  {stored}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The proof box. It takes the accepted verdict's route, not the epoch's: with no verdict, nothing was checked. */
function ProofBox({ verdictRoute, epochRoute }: { verdictRoute: string | undefined; epochRoute: string }) {
  const status = proofStatus(verdictRoute);
  const info = routeInfo(verdictRoute ?? epochRoute);
  return (
    <div data-testid="proof-box" style={{ display: 'grid', gap: 'var(--s5)' }}>
      {status === 'verified' && (
        <p className="say" data-testid="proof-box-verified">
          This verdict was <b>verified by proof</b>: the gate checked an SP1 Groth16 proof that the pinned FlashProve verifier accepted the claim digest above.
        </p>
      )}
      {status === 'no-verdict' && (
        <p className="say" data-testid="proof-box-none">
          <b>No verdict yet: nothing has been verified for this withdrawal.</b> Its epoch's route is "{info.label}". {info.description}
        </p>
      )}
      {status === 'not-checked' && (
        <p className="say" data-testid="proof-box-mock">
          <b>No proof was checked for this withdrawal.</b> Its route is "{info.label}". {info.description} On this devnet MockVerifier stands in for the prover and the
          SP1 wrap. The claim digest and the request are real and built by the contracts; the acceptance is not.
        </p>
      )}
      <div className="shows">
        <div>
          <p className="lab" style={{ paddingBottom: 'var(--s2)' }}>
            <b>With the real route, a proof shows</b>
          </p>
          <ul className="list">
            <li>
              that the verdict token is the committed model's top choice on the exact prompt the contract rebuilt from this withdrawal, under the pinned configuration, given
              the soundness of FlashProve and of the SP1 wrap.
            </li>
          </ul>
        </div>
        <div>
          <p className="lab" style={{ paddingBottom: 'var(--s2)' }}>
            <b>It does not show</b>
          </p>
          <ul className="list">
            <li>that the committed model is exactly Llama 4 Maverick as released (FlashProve proves a quantized integer model);</li>
            <li>that the C++ verifier is sound (FlashProve's soundness is proved in Lean for its Lean verifier; the C++ verifier is tested against it);</li>
            <li>that the model is a good detector, or that the features capture the attack;</li>
            <li>that the model resists an adaptive attacker (the weights are public; the fast-path cap bounds what a wrong CLEAN can release);</li>
            <li>that the prover is live (a silent prover only slows withdrawals);</li>
            <li>anything beyond SP1's own assumptions: its soundness, its Groth16 setup and BN254.</li>
          </ul>
        </div>
      </div>
    </div>
  );
}

const LEGEND: { key: string; label: string; range: Range; k: string }[] = [
  { key: 'template', label: 'The fixed prompt', range: [0, TEMPLATE.fields.tokenName.position - 1], k: 'faint' },
  { key: 'fields', label: "The withdrawal's lines", range: [TEMPLATE.fields.tokenName.position, TEMPLATE.P - 1], k: 'solid' },
  { key: 'verdict', label: 'The verdict word', range: [TEMPLATE.P, TEMPLATE.P], k: 'verdict' },
  { key: 'end', label: 'End token', range: [TEMPLATE.P + 1, TEMPLATE.P + 1], k: 'dia' },
  { key: 'domain', label: 'Chain, gate, withdrawal number', range: [TEMPLATE.fields.chainId.position, TEMPLATE.fields.withdrawalId.position + TEMPLATE.fields.withdrawalId.width - 1], k: 'out' },
  { key: 'filler', label: 'Padding', range: [TEMPLATE.fields.withdrawalId.position + TEMPLATE.fields.withdrawalId.width, TEMPLATE.T - 1], k: 'dot' },
];

const TRIALS: { label: string; position: number }[] = [
  { label: 'Flip the verdict', position: TEMPLATE.P },
  { label: 'Lower the amount', position: TEMPLATE.fields.amountBps.position + 1 },
  { label: 'Another withdrawal number', position: TEMPLATE.fields.withdrawalId.position + TEMPLATE.fields.withdrawalId.width - 1 },
  { label: 'Another gate', position: TEMPLATE.fields.gate.position },
];

/** The trial: the request as a square, tokens the reader can change, and the gate's answer to the changed request. */
function Forge({ data, lit, accepted, mark, setMark }: { data: LoadedRequest; lit: boolean; accepted: boolean; mark: Range | null; setMark: (r: Range | null) => void }) {
  const [hover, setHover] = useState<number | null>(null);
  const [changed, setChanged] = useState<ReadonlySet<number>>(new Set());

  const toggle = (p: number) =>
    setChanged((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });

  const trialTokens = useMemo(() => data.tokens.map((id, p) => (changed.has(p) ? changedToken(data.tokens, p) : id)), [data.tokens, changed]);
  const trialHash = useMemo(() => requestHashOfTokens(trialTokens), [trialTokens]);
  const trialDigest = useMemo(
    () => claimDigest({ modelId: data.epoch.modelId, configHash: data.epoch.configHash, requestHash: trialHash, policy: data.epoch.policy }),
    [data.epoch, trialHash],
  );
  const same = trialDigest === data.claimDigest;
  const model = useMemo<SquareModel>(
    () => ({ tokens: trialTokens, verdict: !accepted ? 'hypothetical' : lit ? 'verified' : 'accepted', changed }),
    [trialTokens, accepted, lit, changed],
  );
  const cell = hover !== null ? cellInfo(hover) : null;

  return (
    <div className="forge">
      <figure>
        <RequestSquare
          model={model}
          mark={mark}
          onHover={setHover}
          onPick={toggle}
          label={`The ${TEMPLATE.T} tokens of the request for withdrawal ${no(data.id)}, as a 32 by 32 square, one mark a token in reading order. The legend beside it names each kind of mark.`}
        />
        <figcaption className="lab">
          <span>
            <b>{TEMPLATE.T} tokens</b>, one mark each
          </span>
          <span>requestOf({data.id.toString()}, {promptWord(data.v)})</span>
        </figcaption>
      </figure>

      <div>
        <div className="read">
          {cell ? (
            <>
              <p className="lab">
                <b>Token {cell.position}</b> · {kindLabel(cell)}
                {changed.has(cell.position) ? ' · changed by you' : ''}
              </p>
              <p className="tok">{JSON.stringify(decodeToken(trialTokens[cell.position])).slice(1, -1) || ' '}</p>
            </>
          ) : (
            <>
              <p className="lab">
                <b>This is what the model read</b>
              </p>
              <p className="say">Point at a mark to read its token. Select any mark to change it, or use a button below.</p>
            </>
          )}
        </div>

        <div className="legend" role="group" aria-label="What the marks are">
          {LEGEND.map((l) => (
            <button key={l.key} type="button" onPointerEnter={() => setMark(l.range)} onPointerLeave={() => setMark(null)} onFocus={() => setMark(l.range)} onBlur={() => setMark(null)}>
              <span className={`k ${l.k === 'verdict' ? (lit ? 'seal-k' : accepted ? 'ink-k' : 'dash') : l.k}`} aria-hidden="true" />
              {l.label}
              <span>{l.range[1] - l.range[0] + 1}</span>
            </button>
          ))}
        </div>

        <div className="cluster" style={{ marginTop: 'var(--s5)' }}>
          {TRIALS.map((t) => (
            <button key={t.label} type="button" className="btn small" aria-pressed={changed.has(t.position)} onClick={() => toggle(t.position)}>
              {t.label}
            </button>
          ))}
          <button type="button" className="btn quiet small" disabled={changed.size === 0} onClick={() => setChanged(new Set())}>
            Reset
          </button>
        </div>

        <div className="answer" aria-live="polite">
          {same ? (
            <Seal kind="wait" now>
              as queued
            </Seal>
          ) : (
            <Seal key={trialDigest} kind="hold" now />
          )}
          <div>
            <h3 data-testid="trial-state">{same ? 'Unchanged. This is the request the gate asks a proof for.' : 'Refused. A proof of this request is not a proof for this withdrawal.'}</h3>
            <p className="pair">
              <span>
                <span className="muted">the gate asks for </span>
                {shortHex(data.claimDigest, 8)}
              </span>
              <span>
                <span className="muted">this request gives </span>
                {shortHex(trialDigest, 8)}
              </span>
            </p>
          </div>
        </div>
        <p className="note">
          <b>In this browser only</b>
          The claim digest is recomputed here from the tokens{changed.size === 0 ? '' : `, ${changed.size} of them changed`}. Nothing is sent. On chain the gate answers a
          mismatch with ProofRejected (see Runs, scenario D3).
        </p>
      </div>
    </div>
  );
}

export function InspectorScreen({ id }: { id?: bigint }) {
  const { devnet } = useApp();
  const feed = useFeed();
  const row = id !== undefined ? feed.byId.get(id) : undefined;
  const accepted = row?.verdict?.v;
  const [choice, setChoice] = useState<number>(Verdict.Clean);
  const v = accepted ?? choice;
  const key = `${row?.status}-${row?.verdict?.digest ?? ''}`;
  const { data, error } = useRequest(row ? id : undefined, v, key);
  const [mark, setMark] = useState<Range | null>(null);
  const dec = useMemo(() => {
    if (!data) return undefined;
    try {
      return decodeRequest(data.tokens);
    } catch {
      return undefined;
    }
  }, [data]);
  const segments = useMemo(() => (data ? segmentRequest(data.tokens) : []), [data]);
  const fixture = data ? fixtureFor(data.requestHash) : undefined;
  const lit = row?.verdict !== undefined && routeInfo(row.verdict.route).proofChecked;

  // The fixed part (system prompt and examples) is one step away; the withdrawal's own message is shown.
  const [fixed, live] = useMemo(() => {
    const first = segments[0];
    if (!first || first.kind !== 'text') return [undefined, segments] as const;
    const cut = first.text.lastIndexOf('<|header_start|>user');
    if (cut <= 0) return [undefined, segments] as const;
    const head: Segment = { ...first, text: first.text.slice(0, cut) };
    const tail: Segment = { ...first, text: first.text.slice(cut) };
    return [head, [tail, ...segments.slice(1)]] as const;
  }, [segments]);

  // The way back and the picker sit in the margin column, on the left: the Activity panel opens on the right.
  const nav = (
    <>
      <a href="#/">Back to the page</a>
      <div className="field pick">
        <select
          id="inspector-pick"
          aria-label="Withdrawal"
          className="select small"
          value={row ? row.id.toString() : ''}
          onChange={(e) => e.target.value && (window.location.hash = `#/pass/${e.target.value}`)}
          data-testid="inspector-pick"
        >
          {!row && <option value="">Choose</option>}
          {feed.rows.map((r) => (
            <option key={r.id.toString()} value={r.id.toString()}>
              {no(r.id)}
            </option>
          ))}
        </select>
      </div>
    </>
  );

  if (id === undefined || !row) {
    return (
      <section>
        <ScreenHead name={nav} title={id !== undefined ? `Withdrawal ${no(id)} is not at this gate.` : 'Choose a withdrawal.'}>
          {id !== undefined ? 'It appears once the gate has queued it.' : feed.rows.length > 0 ? 'Every withdrawal at this gate is in the list.' : 'No withdrawals yet.'}
        </ScreenHead>
      </section>
    );
  }

  const tok = feed.token(row.token);
  const t = timerOf(row.status, row.queuedAt, row.lock?.unlockAt, feed.params?.grace, feed.chainTime);
  // With a wallet at hand and a verdict still possible, the steps carry buttons instead of "nothing yet" sentences.
  const acting = devnet !== null && row.status === Status.Pending && !row.verdict && !(t.kind === 'grace' && t.passed);
  const total = t.kind === 'grace' ? feed.params?.grace : t.kind === 'unlock' ? feed.params?.lock : undefined;

  return (
    <section>
      <ScreenHead
        name={nav}
        titleTestId="inspector-title"
        title={
          <>
            <span>Withdrawal {no(row.id)}</span> <StatusState row={row} />
          </>
        }
      />

      <Block label="The withdrawal">
        <div className="detail">
        <div className="led">
          <Pass row={row} />
        </div>
        <ol className="route">
          <li>
            <span className="k">1</span>
            <div className="what">
              <h3>Queued</h3>
              <p className="fact">
                {tok ? `${formatAmount(row.amount, tok.decimals)} ${tok.symbol}` : row.amount.toString()} for{' '}
                <Explorer kind="address" value={row.recipient}>
                  <code className="hash">{shortHex(row.recipient, 6)}</code>
                </Explorer>
                , queued {row.queuedAt !== undefined ? formatTimestamp(row.queuedAt) : '...'} in block {row.queued.blockNumber.toString()}. <Tx hash={row.queued.hash} label="tx" />
              </p>
            </div>
          </li>
          <li data-on={row.verdict !== undefined}>
            <span className="k">2</span>
            <div className="what">
              <h3>Model</h3>
              <p className="fact" data-testid="inspector-verdict">
                {row.verdict ? (
                  <>
                    {verdictName(row.verdict.v)} ({verdictWordText(row.verdict.v, row.verdict.route)})
                  </>
                ) : acting ? null : (
                  'No verdict yet.'
                )}
              </p>
              <ModelStep row={row} />
            </div>
          </li>
          <li data-on={row.verdict !== undefined}>
            <span className="k">3</span>
            <div className="what">
              <h3>Proof</h3>
              <p className="fact" data-testid="inspector-verification-tx">
                {row.verdict ? (
                  <>
                    <RouteState route={row.verdict.route} /> <Tx hash={row.verdict.tx.hash} label="tx" /> in block {row.verdict.tx.blockNumber.toString()}
                    {!routeInfo(row.verdict.route).proofChecked && <span className="muted"> (called MockVerifier, which checks no proof)</span>}
                  </>
                ) : acting ? null : (
                  'Nothing has been verified.'
                )}
              </p>
              <ProofStep row={row} />
            </div>
          </li>
          <li>
            <span className="k">4</span>
            <div className="what">
              <h3>Gate</h3>
              <p className="fact">
                {row.status === Status.Pending && (
                  <>
                    Pending. <TimerCell t={t} total={total} />
                  </>
                )}
                {row.status === Status.Locked && row.lock && (
                  <>
                    Held, reason {row.lock.reason}, until {formatTimestamp(row.lock.unlockAt)}. <Tx hash={row.lock.tx.hash} label="tx" />
                  </>
                )}
                {row.status === Status.Released && row.release && (
                  <>
                    Released, path {row.release.path}. <Tx hash={row.release.tx.hash} label="tx" />
                  </>
                )}
                {row.status === Status.Cancelled && (
                  <>
                    Cancelled by council. The funds stay in the vault. <Tx hash={row.cancel?.tx.hash} label="tx" />
                  </>
                )}
              </p>
              <GateStep row={row} />
            </div>
          </li>
        </ol>
      </div>
      </Block>

      {error && (
        <p className="msg" role="alert">
          {error}
        </p>
      )}
      {!data && !error && <State kind="pending">Reading requestOf</State>}

      {data && (
        <Block label="Details">
          <More title="Try to forge it" aside="Change a token the model read">
            {accepted === undefined && (
              <p className="cluster lab" style={{ marginBottom: 'var(--s4)' }}>
                No verdict yet. Show the request for
                <span className="seg" role="group" aria-label="Show the request for a verdict">
                  <button type="button" aria-pressed={choice === Verdict.Clean} onClick={() => setChoice(Verdict.Clean)}>
                    CLEAN
                  </button>
                  <button type="button" aria-pressed={choice === Verdict.Suspicious} onClick={() => setChoice(Verdict.Suspicious)}>
                    FLAG
                  </button>
                </span>
              </p>
            )}
            <Forge key={data.requestHash} data={data} lit={lit} accepted={accepted !== undefined} mark={mark} setMark={setMark} />
          </More>
          <More title="What the model read" aside={`${TEMPLATE.T} tokens · ${isDraft() ? 'template: draft' : 'template: frozen'}`}>
            {dec && <FieldsTable data={data} dec={dec} setMark={setMark} />}
            <div data-testid="decoded-prompt">
              {fixed && (
                <More plain title="The fixed part: system prompt and four examples">
                  <pre className="prompt">
                    <SegmentView s={fixed} lit={lit} mark={mark} setMark={setMark} />
                  </pre>
                </More>
              )}
              <pre className="prompt">
                {live.map((s, i) => (
                  <SegmentView key={i} s={s} lit={lit} mark={mark} setMark={setMark} />
                ))}
              </pre>
            </div>
            <Note>
              Rendered from the {TEMPLATE.T} token ids that requestOf returns, with fixtures/template/vocab_subset.json. Range r:e = {TEMPLATE.r}:{TEMPLATE.e}. Prompt at 0 to{' '}
              {TEMPLATE.P - 1}, verdict at {TEMPLATE.P}, end token at {TEMPLATE.P + 1}, domain separator at {TEMPLATE.fields.chainId.position} to{' '}
              {TEMPLATE.fields.withdrawalId.position + TEMPLATE.fields.withdrawalId.width - 1}, then padding (docs/SPEC.md § 2.3).
            </Note>
          </More>

          <More title="The claim a proof must bind" aside={shortHex(data.claimDigest, 6)}>
            <dl className="kv">
              <div>
                <dt>Verdict in the request</dt>
                <dd>
                  {verdictName(data.v)} (token {promptWord(data.v)} at position {TEMPLATE.P})
                </dd>
              </div>
              <div>
                <dt>Request hash</dt>
                <dd>
                  <Full value={data.requestHash} testId="request-hash" /> <span className="muted">(requestHashOf)</span>
                  {fixture && (
                    <div className="muted" data-testid="fixture-match">
                      Equals fixtures/scenarios/{fixture.scenario}.json, withdrawal {fixture.withdrawalId}, {fixture.verdict}.
                    </div>
                  )}
                </dd>
              </div>
              <div>
                <dt>Claim digest</dt>
                <dd>
                  <Full value={data.claimDigest} testId="claim-digest" /> <span className="muted">(claimDigestOf)</span>
                </dd>
              </div>
              {row.verdict && (
                <div>
                  <dt>Digest in the Verdict event</dt>
                  <dd>
                    <Full value={row.verdict.digest as Hex} />
                  </dd>
                </div>
              )}
            </dl>
          </More>

          {dec && (
            <More title="Checks redone in this browser" aside="From requestOf, requestHashOf, claimDigestOf and the fixtures">
              <RequestChecks data={data} dec={dec} />
            </More>
          )}

          <More title={`Epoch ${row.configEpoch.toString()}: the model, its configuration, the verifier`} aside="What this withdrawal was queued under" testId="epoch-more">
            <EpochFields e={data.epoch} route={data.epochRoute} />
          </More>

          <More title="What a proof shows, and what it does not" aside="docs/PRD.md § 9">
            <ProofBox verdictRoute={row.verdict?.route} epochRoute={data.epochRoute} />
          </More>
        </Block>
      )}
    </section>
  );
}
