// Details of one withdrawal (#/pass/<id>): summary, transactions, interactive 32x32 token forge (open by default)
// with optional on-chain rejection tests when pending, plus prompt, claim hashes, local checks, and epoch params.
import { useMemo, useState, type ReactNode } from 'react';
import type { Hex } from 'viem';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { useRunFor, type RecordedRun } from '../state/recorded';
import { useRequest, type LoadedRequest } from '../state/request';
import { formatBps, formatTimestamp, promptWord, proofStatus, routeInfo, shortHex, Status, timerOf, Verdict, verdictName, verdictWordText } from '../lib/format';
import { claimDigest } from '../lib/claims';
import { requestHashOfTokens } from '../lib/requestFile';
import { decodeRequest, decodeToken, isDraft, segmentRequest, TEMPLATE, unknownIds, type DecodedRequest, type Segment } from '../lib/template';
import { fixtureFor } from '../lib/fixtures';
import { ActionButton, Block, Full, More, Note, RouteState, ScreenHead, State, StatusState, Tx } from '../ui/common';
import { no } from '../page/bits';
import { Pass, Seal } from '../ui/Pass';
import { EpochFields } from '../ui/Epoch';
import { RequestSquare } from '../ui/RequestSquare';
import { cellInfo, changedToken, type CellInfo, type SquareModel } from '../figures/requestSquare';

type Range = [number, number];

const LIMITS_URL = 'https://github.com/Lucid-Computing/sekisho#limits';

function kindLabel(c: CellInfo): string {
  switch (c.kind) {
    case 'template':
      return 'template';
    case 'field':
    case 'name':
      return `field ${c.field}`;
    case 'verdict':
      return 'verdict';
    case 'end':
      return 'end token';
    case 'domain':
      return `domain · ${c.field}`;
    default:
      return 'padding';
  }
}

function SegmentView({ s, lit, mark, setMark }: { s: Segment; lit: boolean; mark: Range | null; setMark: (r: Range | null) => void }) {
  if (s.kind === 'filler') {
    return (
      <span className="tok k-filler" title={`positions ${s.start} to ${s.end - 1}`}>
        [pad: {TEMPLATE.fillerId} × {s.end - s.start}]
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
  const label = s.kind === 'verdict' ? 'verdict' : s.kind === 'end' ? 'end token' : s.field;
  const on = mark !== null && mark[0] === s.start && mark[1] === s.end - 1;
  return (
    <span
      className={`tok k-${s.kind}${s.kind === 'verdict' && lit ? ' lit' : ''}`}
      title={`${label} [${s.start}..${s.end - 1}]`}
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
      <State kind={ok ? 'verified' : 'failed'}>{ok ? 'Pass' : 'Fail'}</State>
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
        <code>requestHashOf</code> matches local <code>keccak256(tokens)</code>
      </Check>
      <Check ok={browserDigest === data.claimDigest} testId="check-claim-digest">
        <code>claimDigestOf</code> matches local claim hash
      </Check>
      <Check ok={dec.templateMismatches.length === 0 && data.epoch.templateHash === TEMPLATE.templateHash}>
        Template tokens match frozen hash <code>{shortHex(TEMPLATE.templateHash, 4)}</code>
      </Check>
      <Check ok={unknown.length === 0}>All token IDs in vocab subset{unknown.length ? ` (unknown: ${unknown.join(', ')})` : ''}</Check>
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
        Prompt feature fields match on-chain snapshot
      </Check>
      <Check ok={dec.verdict === verdictName(data.v) && dec.endOk} testId="check-verdict">
        Token at P ({TEMPLATE.P}) is <code>{promptWord(data.v)}</code> followed by end token
      </Check>
      <Check ok={dec.chainId === BigInt(d.chainId) && dec.gate === d.gate.toLowerCase() && dec.withdrawalId === data.id} testId="check-domain">
        Domain binds chain {dec.chainId.toString()}, gate <code>{shortHex(dec.gate, 4)}</code>, withdrawal #{dec.withdrawalId.toString()}
      </Check>
      <Check ok={dec.fillerMismatches === 0}>
        Padding is token {TEMPLATE.fillerId} through position {TEMPLATE.T - 1}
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
            <th scope="col">Prompt</th>
            <th scope="col">On-chain</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, inPrompt, stored]) => {
            const slot = TEMPLATE.fields[name as keyof typeof TEMPLATE.fields];
            const range: Range = [slot.position, slot.position + slot.width - 1];
            return (
              <tr key={name} onPointerEnter={() => setMark(range)} onPointerLeave={() => setMark(null)}>
                <th scope="row">{name}</th>
                <td className="v wide-only" data-label="Positions">
                  {range[0]} to {range[1]}
                </td>
                <td className="v" data-label="Prompt">
                  {inPrompt}
                </td>
                <td className="v" data-label="On-chain">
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

/** One-line verification status + link to the full trust assumptions and limits. */
function ProofSummary({ verdictRoute, epochRoute }: { verdictRoute: string | undefined; epochRoute: string }) {
  const status = proofStatus(verdictRoute);
  const info = routeInfo(verdictRoute ?? epochRoute);
  return (
    <div className="proof-line" data-testid="proof-box">
      {status === 'verified' && (
        <span data-testid="proof-box-verified">
          <b>Verified on chain</b> with an SP1 Groth16 proof wrapping FlashProve.{' '}
          <a href={LIMITS_URL} target="_blank" rel="noreferrer">
            Limits ↗
          </a>
        </span>
      )}
      {status === 'no-verdict' && (
        <span className="muted" data-testid="proof-box-none">
          No verdict yet (epoch uses route <code>{info.label}</code>).{' '}
          <a href={LIMITS_URL} target="_blank" rel="noreferrer">
            Limits ↗
          </a>
        </span>
      )}
      {status === 'not-checked' && (
        <span className="muted" data-testid="proof-box-mock">
          <b>No proof checked:</b> accepted by MockVerifier (route <code>{info.label}</code>, Anvil only).{' '}
          <a href={LIMITS_URL} target="_blank" rel="noreferrer">
            Limits ↗
          </a>
        </span>
      )}
    </div>
  );
}

const LEGEND: { key: string; label: string; range: Range; k: string }[] = [
  { key: 'template', label: 'Template', range: [0, TEMPLATE.fields.tokenName.position - 1], k: 'faint' },
  { key: 'fields', label: 'Withdrawal', range: [TEMPLATE.fields.tokenName.position, TEMPLATE.P - 1], k: 'solid' },
  { key: 'verdict', label: 'Verdict', range: [TEMPLATE.P, TEMPLATE.P], k: 'verdict' },
  { key: 'end', label: 'End token', range: [TEMPLATE.P + 1, TEMPLATE.P + 1], k: 'dia' },
  { key: 'domain', label: 'Domain', range: [TEMPLATE.fields.chainId.position, TEMPLATE.fields.withdrawalId.position + TEMPLATE.fields.withdrawalId.width - 1], k: 'out' },
  { key: 'filler', label: 'Padding', range: [TEMPLATE.fields.withdrawalId.position + TEMPLATE.fields.withdrawalId.width, TEMPLATE.T - 1], k: 'dot' },
];

const TRIALS: { label: string; position: number }[] = [
  { label: 'Flip verdict', position: TEMPLATE.P },
  { label: 'Lower amount', position: TEMPLATE.fields.amountBps.position + 1 },
  { label: 'Wrong ID', position: TEMPLATE.fields.withdrawalId.position + TEMPLATE.fields.withdrawalId.width - 1 },
  { label: 'Wrong gate', position: TEMPLATE.fields.gate.position },
];

function flipOneByte(proof: Hex): Hex {
  const at = 2 + 2 * 40;
  const was = proof.slice(at, at + 2);
  return `${proof.slice(0, at)}${was === '00' ? '01' : '00'}${proof.slice(at + 2)}` as Hex;
}

const stackOf = (r: RecordedRun) => r.stack.split('-').pop() ?? r.stack;

/** On-chain bad-proof tests (D3) for pending withdrawals on a proof route. */
function OnChainRejection({ id }: { id: bigint }) {
  const { devnet } = useApp();
  const feed = useFeed();
  const row = feed.byId.get(id);
  const { run, match, others } = useRunFor(id);
  if (!devnet || !row || row.status !== Status.Pending || row.verdict) return null;
  const mock = feed.params !== undefined && !routeInfo(feed.params.currentRoute).proofChecked;
  if (mock) return null;
  const t = timerOf(row.status, row.queuedAt, row.lock?.unlockAt, feed.params?.grace, feed.chainTime);
  if (t.kind === 'grace' && t.passed) return null;

  const mine = run && match ? run : undefined;
  const tries: { key: string; label: string; v: number; proof: Hex }[] = [];
  if (mine) {
    const other = mine.v === Verdict.Clean ? Verdict.Suspicious : Verdict.Clean;
    tries.push({ key: 'word', label: `Submit as ${promptWord(other)}`, v: other, proof: mine.proof });
    tries.push({ key: 'flip', label: 'Flip 1 proof byte', v: mine.v, proof: flipOneByte(mine.proof) });
  }
  for (const r of others) tries.push({ key: `${stackOf(r)}-${r.id}`, label: `Reuse ${stackOf(r)} ${no(r.id)} proof`, v: r.v, proof: r.proof });
  if (tries.length === 0) return null;

  const attempt = (v: number, proof: Hex) => async () => {
    const res = await devnet.attemptVerdict(id, v, proof);
    return res.tx.status === 'reverted' ? `Reverted: ${res.error?.name ?? 'reverted'}` : `${no(id)} accepted (${promptWord(v)})`;
  };

  return (
    <div className="act tries" data-testid="tries">
      <span className="lab">Test on-chain rejection</span>
      {tries.map((tr) => (
        <ActionButton key={tr.key} label={tr.label} testId={`try-${tr.key}`} run={attempt(tr.v, tr.proof)} />
      ))}
    </div>
  );
}

/** Interactive 32×32 token grid: click any token to see the claim digest diverge. */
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
          label={`${TEMPLATE.T} tokens for withdrawal ${no(data.id)} as a 32×32 grid.`}
        />
        <figcaption className="lab">
          <span>
            <b>{TEMPLATE.T} tokens</b> (32×32)
          </span>
          <span>
            requestOf({data.id.toString()}, {promptWord(data.v)})
          </span>
        </figcaption>
      </figure>

      <div>
        <div className="read">
          {cell ? (
            <>
              <p className="lab">
                <b>Token {cell.position}</b> · {kindLabel(cell)}
                {changed.has(cell.position) ? ' · modified' : ''}
              </p>
              <p className="tok">{JSON.stringify(decodeToken(trialTokens[cell.position])).slice(1, -1) || ' '}</p>
            </>
          ) : (
            <>
              <p className="lab">
                <b>Token map</b>
              </p>
              <p className="muted">Hover any cell to read the token. Click one to change it.</p>
            </>
          )}
        </div>

        <div className="legend" role="group" aria-label="Token regions">
          {LEGEND.map((l) => (
            <button key={l.key} type="button" onPointerEnter={() => setMark(l.range)} onPointerLeave={() => setMark(null)} onFocus={() => setMark(l.range)} onBlur={() => setMark(null)}>
              <span className={`k ${l.k === 'verdict' ? (lit ? 'seal-k' : accepted ? 'ink-k' : 'dash') : l.k}`} aria-hidden="true" />
              {l.label}
              <span>{l.range[1] - l.range[0] + 1}</span>
            </button>
          ))}
        </div>

        <div className="cluster" style={{ marginTop: 'var(--s4)' }}>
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
              match
            </Seal>
          ) : (
            <Seal key={trialDigest} kind="hold" now />
          )}
          <div>
            <h3 data-testid="trial-state">{same ? 'Matches on-chain claim' : 'Mismatch (gate reverts with ProofRejected)'}</h3>
            <p className="pair">
              <span>
                <span className="muted">Expected </span>
                {shortHex(data.claimDigest, 8)}
              </span>
              <span>
                <span className="muted">Modified </span>
                {shortHex(trialDigest, 8)}
              </span>
            </p>
          </div>
        </div>
        <p className="note">Recomputed locally in your browser{changed.size > 0 ? ` (${changed.size} token${changed.size > 1 ? 's' : ''} changed)` : ''}.</p>
        <OnChainRejection id={data.id} />
      </div>
    </div>
  );
}

export function InspectorScreen({ id }: { id?: bigint }) {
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

  const [fixed, live] = useMemo(() => {
    const first = segments[0];
    if (!first || first.kind !== 'text') return [undefined, segments] as const;
    const cut = first.text.lastIndexOf('<|header_start|>user');
    if (cut <= 0) return [undefined, segments] as const;
    const head: Segment = { ...first, text: first.text.slice(0, cut) };
    const tail: Segment = { ...first, text: first.text.slice(cut) };
    return [head, [tail, ...segments.slice(1)]] as const;
  }, [segments]);

  const nav = (
    <>
      <a href="#/">← Back</a>
      <div className="field pick">
        <select
          id="inspector-pick"
          aria-label="Withdrawal"
          className="select small"
          value={row ? row.id.toString() : ''}
          onChange={(e) => e.target.value && (window.location.hash = `#/pass/${e.target.value}`)}
          data-testid="inspector-pick"
        >
          {!row && <option value="">Select</option>}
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
        <ScreenHead name={nav} title={id !== undefined ? `Withdrawal ${no(id)} not found` : 'Select a withdrawal'}>
          {id !== undefined ? 'Not queued on this gate.' : feed.rows.length > 0 ? 'Pick a withdrawal from the selector.' : 'No withdrawals yet.'}
        </ScreenHead>
      </section>
    );
  }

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

      <Block label="Overview">
        <div className="led">
          <Pass row={row} />
        </div>
        <dl className="meta-strip">
          <div>
            <dt>Queued</dt>
            <dd>
              {row.queuedAt !== undefined ? formatTimestamp(row.queuedAt) : '…'} · block {row.queued.blockNumber.toString()} · <Tx hash={row.queued.hash} />
            </dd>
          </div>
          <div>
            <dt>Verdict</dt>
            <dd data-testid="inspector-verdict">
              {row.verdict ? `${verdictName(row.verdict.v)} · ${verdictWordText(row.verdict.v, row.verdict.route)}` : 'Pending'}
            </dd>
          </div>
          <div>
            <dt>Proof</dt>
            <dd data-testid="inspector-verification-tx">
              {row.verdict ? (
                <>
                  <RouteState route={row.verdict.route} /> · <Tx hash={row.verdict.tx.hash} /> (block {row.verdict.tx.blockNumber.toString()})
                </>
              ) : (
                'None'
              )}
            </dd>
          </div>
          {row.status === Status.Locked && row.lock && (
            <div>
              <dt>Lock</dt>
              <dd>
                {row.lock.reason} until {formatTimestamp(row.lock.unlockAt)} · <Tx hash={row.lock.tx.hash} />
              </dd>
            </div>
          )}
          {row.status === Status.Released && row.release && (
            <div>
              <dt>Release</dt>
              <dd>
                {row.release.path} · <Tx hash={row.release.tx.hash} />
              </dd>
            </div>
          )}
          {row.status === Status.Cancelled && row.cancel && (
            <div>
              <dt>Cancel</dt>
              <dd>
                Council · <Tx hash={row.cancel.tx.hash} />
              </dd>
            </div>
          )}
        </dl>
        {data && <ProofSummary verdictRoute={row.verdict?.route} epochRoute={data.epochRoute} />}
      </Block>

      {error && (
        <p className="msg" role="alert">
          {error}
        </p>
      )}
      {!data && !error && <State kind="pending">Reading requestOf…</State>}

      {data && (
        <>
          <Block label="Token forge">
            {accepted === undefined && (
              <p className="cluster lab" style={{ marginBottom: 'var(--s4)' }}>
                Preview verdict
                <span className="seg" role="group" aria-label="Preview verdict">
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
          </Block>

          <Block label="Inspection">
            <More title="Decoded prompt" aside={`${TEMPLATE.T} tokens · ${isDraft() ? 'draft' : 'frozen'}`}>
              {dec && <FieldsTable data={data} dec={dec} setMark={setMark} />}
              <div data-testid="decoded-prompt">
                {fixed && (
                  <More plain title="System prompt & examples">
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
                Decoded from <code>requestOf</code> using <code>vocab_subset.json</code> (r:e = {TEMPLATE.r}:{TEMPLATE.e}, verdict at P = {TEMPLATE.P}).
              </Note>
            </More>

            <More title="Claim & hashes" aside={shortHex(data.claimDigest, 6)}>
              <dl className="kv">
                <div>
                  <dt>Verdict token</dt>
                  <dd>
                    {verdictName(data.v)} (<code>{promptWord(data.v)}</code> at {TEMPLATE.P})
                  </dd>
                </div>
                <div>
                  <dt>Request hash</dt>
                  <dd>
                    <Full value={data.requestHash} testId="request-hash" />
                    {fixture && (
                      <div className="muted" data-testid="fixture-match">
                        Matches fixtures/scenarios/{fixture.scenario}.json (#{fixture.withdrawalId}, {fixture.verdict})
                      </div>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Claim digest</dt>
                  <dd>
                    <Full value={data.claimDigest} testId="claim-digest" />
                  </dd>
                </div>
                {row.verdict && (
                  <div>
                    <dt>Event digest</dt>
                    <dd>
                      <Full value={row.verdict.digest as Hex} />
                    </dd>
                  </div>
                )}
              </dl>
            </More>

            {dec && (
              <More title="Local checks" aside="Recomputed in browser">
                <RequestChecks data={data} dec={dec} />
              </More>
            )}

            <More title={`Epoch ${row.configEpoch.toString()}`} aside="Pinned config" testId="epoch-more">
              <EpochFields e={data.epoch} route={data.epochRoute} />
            </More>
          </Block>
        </>
      )}
    </section>
  );
}
