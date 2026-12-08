import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Hex } from 'viem';
import { inferenceVerifierAbi, sekishoConfigAbi, sekishoGateAbi } from '../generated/abis';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import {
  bytes32ToLabel,
  formatAmount,
  formatBps,
  formatTimestamp,
  promptWord,
  proofStatus,
  routeInfo,
  Verdict,
  verdictName,
  verdictWordText,
} from '../lib/format';
import { claimDigest } from '../lib/claims';
import { requestHashOfTokens } from '../lib/requestFile';
import { decodeRequest, isDraft, segmentRequest, TEMPLATE, unknownIds, type DecodedRequest, type Segment } from '../lib/template';
import { fixtureFor } from '../lib/fixtures';
import { Full, Note, RouteBadge, StatusBadge, Tx } from '../components/common';
import { EpochFields, type EpochView } from '../components/EpochTable';

interface Loaded {
  id: bigint;
  v: number;
  tokens: number[];
  requestHash: Hex;
  claimDigest: Hex;
  epoch: EpochView;
  epochRoute: string;
  features: {
    tokenIndex: number;
    amountBps: number;
    outflow1hBps: number;
    outflow24hBps: number;
    count1h: number;
    newRecipient: boolean;
  };
}

function useInspectorData(id: bigint | undefined, v: number, key: string) {
  const { cfg, pub } = useApp();
  const d = cfg.deployment;
  const [data, setData] = useState<Loaded>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (id === undefined) return;
    let stop = false;
    (async () => {
      const gate = { address: d.gate, abi: sekishoGateAbi } as const;
      const w = await pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [id] });
      const [tokens, requestHash, digest, epoch] = await Promise.all([
        pub.readContract({ ...gate, functionName: 'requestOf', args: [id, v] }),
        pub.readContract({ ...gate, functionName: 'requestHashOf', args: [id, v] }),
        pub.readContract({ ...gate, functionName: 'claimDigestOf', args: [id, v] }),
        pub.readContract({ address: d.config, abi: sekishoConfigAbi, functionName: 'epoch', args: [w.configEpoch] }),
      ]);
      const route = await pub.readContract({ address: epoch.verifier, abi: inferenceVerifierAbi, functionName: 'route' });
      if (stop) return;
      setData({
        id,
        v,
        tokens: tokens.map(Number),
        requestHash,
        claimDigest: digest,
        epoch: epoch as EpochView,
        epochRoute: bytes32ToLabel(route),
        features: {
          tokenIndex: Number(w.features.tokenIndex),
          amountBps: Number(w.features.amountBps),
          outflow1hBps: Number(w.features.outflow1hBps),
          outflow24hBps: Number(w.features.outflow24hBps),
          count1h: Number(w.features.count1h),
          newRecipient: w.features.newRecipient,
        },
      });
      setError(undefined);
    })().catch((err) => !stop && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      stop = true;
    };
  }, [id, v, key, pub, d.gate, d.config]);
  return { data: data && data.id === id && data.v === v ? data : undefined, error };
}

function SegmentView({ s }: { s: Segment }) {
  if (s.kind === 'filler') {
    return (
      <span className="seg filler" title={`positions ${s.start} to ${s.end - 1}`}>
        [filler: token {TEMPLATE.fillerId} x {s.end - s.start}]
      </span>
    );
  }
  if (s.kind === 'text') {
    const parts = s.text.split(/(<\|[a-z_]+\|>)/g);
    return (
      <>
        {parts.map((p, i) =>
          /^<\|[a-z_]+\|>$/.test(p) ? (
            <span key={i} className="seg special">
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
  return (
    <span className={`seg ${s.kind}`} title={`${label}, positions ${s.start} to ${s.end - 1}`} data-testid={`seg-${s.field ?? s.kind}`}>
      {s.text}
    </span>
  );
}

function Check({ ok, children, testId }: { ok: boolean; children: ReactNode; testId?: string }) {
  return (
    <li className={ok ? 'ok' : 'bad'} data-testid={testId} data-ok={ok}>
      {ok ? 'yes' : 'NO'}: {children}
    </li>
  );
}

function RequestChecks({ data, dec }: { data: Loaded; dec: DecodedRequest }) {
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
      <Check
        ok={dec.chainId === BigInt(d.chainId) && dec.gate === d.gate.toLowerCase() && dec.withdrawalId === data.id}
        testId="check-domain"
      >
        the domain separator names chain {dec.chainId.toString()}, gate 0x...{dec.gate.slice(-6)} and withdrawal {dec.withdrawalId.toString()}
      </Check>
      <Check ok={dec.fillerMismatches === 0}>padding is token {TEMPLATE.fillerId} to position {TEMPLATE.T - 1}</Check>
    </ul>
  );
}

function FieldsTable({ data, dec }: { data: Loaded; dec: DecodedRequest }) {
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
    <table className="compact" data-testid="fields-table">
      <thead>
        <tr>
          <th>Field</th>
          <th>Positions</th>
          <th>In the prompt</th>
          <th>Stored by the gate</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([name, inPrompt, stored]) => {
          const slot = TEMPLATE.fields[name as keyof typeof TEMPLATE.fields];
          return (
            <tr key={name}>
              <td>{name}</td>
              <td>
                {slot.position} to {slot.position + slot.width - 1}
              </td>
              <td>{inPrompt}</td>
              <td>{stored}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** The proof box. It takes the accepted verdict's route, not the epoch's: with no verdict, nothing was checked. */
function ProofBox({ verdictRoute, epochRoute }: { verdictRoute: string | undefined; epochRoute: string }) {
  const status = proofStatus(verdictRoute);
  const info = routeInfo(verdictRoute ?? epochRoute);
  return (
    <div className={`box ${status === 'verified' ? '' : 'mock'}`} data-testid="proof-box">
      <h3>What the proof shows, and what it does not</h3>
      {status === 'verified' && (
        <p data-testid="proof-box-verified">
          This verdict was <strong>verified by proof</strong>: the gate checked an SP1 Groth16 proof that the pinned FlashProve
          verifier accepted the claim digest above.
        </p>
      )}
      {status === 'no-verdict' && (
        <p data-testid="proof-box-none">
          <strong>No verdict yet: nothing has been verified for this withdrawal.</strong> Its epoch's route is "{info.label}".{' '}
          {info.description}
        </p>
      )}
      {status === 'not-checked' && (
        <p data-testid="proof-box-mock">
          <strong>No proof was checked for this withdrawal.</strong> Its route is "{info.label}". {info.description} On this devnet
          MockVerifier stands in for the prover and the SP1 wrap. The claim digest and the request are real and built by the contracts;
          the acceptance is not.
        </p>
      )}
      <p>With the real route, a proof shows that the verdict token is the committed model's top choice on the exact prompt the contract rebuilt from this withdrawal, under the pinned configuration, given the soundness of FlashProve and of the SP1 wrap.</p>
      <p>It does not show:</p>
      <ul>
        <li>that the committed model is exactly Llama 4 Maverick as released (FlashProve proves a quantized integer model);</li>
        <li>that the C++ verifier is sound (FlashProve's soundness is proved in Lean for its Lean verifier; the C++ verifier is tested against it);</li>
        <li>that the model is a good detector, or that the features capture the attack;</li>
        <li>that the model resists an adaptive attacker (the weights are public; the fast-path cap bounds what a wrong CLEAN can release);</li>
        <li>that the prover is live (a silent prover only slows withdrawals);</li>
        <li>anything beyond SP1's own assumptions: its soundness, its Groth16 setup and BN254.</li>
      </ul>
      <p className="muted">Source: docs/PRD.md § 9.</p>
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
  const { data, error } = useInspectorData(row ? id : undefined, v, key);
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
  const tok = row ? feed.token(row.token) : undefined;

  return (
    <section>
      <h1>Inspector</h1>
      <div className="picker">
        <label>
          Withdrawal{' '}
          <select
            value={id?.toString() ?? ''}
            onChange={(e) => (window.location.hash = e.target.value ? `#/inspector/${e.target.value}` : '#/inspector')}
            data-testid="inspector-pick"
          >
            <option value="">choose</option>
            {feed.rows.map((r) => (
              <option key={r.id.toString()} value={r.id.toString()}>
                #{r.id.toString()}
              </option>
            ))}
          </select>
        </label>
      </div>
      {id === undefined ? (
        <p className="muted">Choose a withdrawal.</p>
      ) : !row ? (
        <p className="muted">Withdrawal {id.toString()} is not in the feed (yet).</p>
      ) : (
        <>
          <h2 data-testid="inspector-title">
            Withdrawal #{row.id.toString()} <StatusBadge status={row.status} />
          </h2>
          <dl className="kv">
            <dt>Amount</dt>
            <dd>{tok ? `${formatAmount(row.amount, tok.decimals)} ${tok.symbol}` : row.amount.toString()}</dd>
            <dt>Recipient</dt>
            <dd>
              <Full value={row.recipient} />
            </dd>
            <dt>Queued</dt>
            <dd>
              {row.queuedAt !== undefined ? formatTimestamp(row.queuedAt) : '...'} in block {row.queued.blockNumber.toString()},
              config epoch {row.configEpoch.toString()} <Tx hash={row.queued.hash} label="tx" />
            </dd>
            <dt>Verdict</dt>
            <dd data-testid="inspector-verdict">
              {row.verdict ? (
                <>
                  {verdictName(row.verdict.v)} ({verdictWordText(row.verdict.v, row.verdict.route)}) <RouteBadge route={row.verdict.route} />
                </>
              ) : (
                <span className="muted">none yet</span>
              )}
            </dd>
            <dt>Verification transaction</dt>
            <dd data-testid="inspector-verification-tx">
              {row.verdict ? (
                <>
                  <Tx hash={row.verdict.tx.hash} /> in block {row.verdict.tx.blockNumber.toString()}
                  {!routeInfo(row.verdict.route).proofChecked && <span className="muted"> (called MockVerifier, which checks no proof)</span>}
                </>
              ) : (
                <span className="muted">none</span>
              )}
            </dd>
            {row.lock && (
              <>
                <dt>Lock</dt>
                <dd>
                  reason {row.lock.reason}, until {formatTimestamp(row.lock.unlockAt)} <Tx hash={row.lock.tx.hash} label="tx" />
                </dd>
              </>
            )}
            {row.release && (
              <>
                <dt>Release</dt>
                <dd>
                  path {row.release.path} <Tx hash={row.release.tx.hash} label="tx" />
                </dd>
              </>
            )}
            {row.cancel && (
              <>
                <dt>Cancelled</dt>
                <dd>
                  <Tx hash={row.cancel.tx.hash} label="tx" />
                </dd>
              </>
            )}
          </dl>

          <h2>The claim</h2>
          {accepted === undefined && (
            <div className="toggle">
              No verdict yet. Show the request for:{' '}
              <button className={choice === Verdict.Clean ? 'active' : ''} onClick={() => setChoice(Verdict.Clean)}>
                CLEAN
              </button>
              <button className={choice === Verdict.Suspicious ? 'active' : ''} onClick={() => setChoice(Verdict.Suspicious)}>
                FLAG (Suspicious)
              </button>
            </div>
          )}
          {error && <p className="error">{error}</p>}
          {data && (
            <>
              <dl className="kv">
                <dt>Verdict in the request</dt>
                <dd>
                  {verdictName(data.v)} (token {promptWord(data.v)} at position {TEMPLATE.P})
                </dd>
                <dt>Request hash</dt>
                <dd>
                  <Full value={data.requestHash} testId="request-hash" /> <span className="muted">(requestHashOf)</span>
                  {fixture && (
                    <div className="muted" data-testid="fixture-match">
                      Equals fixtures/scenarios/{fixture.scenario}.json, withdrawal {fixture.withdrawalId}, {fixture.verdict}.
                    </div>
                  )}
                </dd>
                <dt>Claim digest</dt>
                <dd>
                  <Full value={data.claimDigest} testId="claim-digest" /> <span className="muted">(claimDigestOf)</span>
                </dd>
                {row.verdict && (
                  <>
                    <dt>Digest in the Verdict event</dt>
                    <dd>
                      <Full value={row.verdict.digest} />
                    </dd>
                  </>
                )}
              </dl>
              <h3>Epoch {row.configEpoch.toString()}</h3>
              <EpochFields e={data.epoch} route={data.epochRoute} />
              {dec && <RequestChecks data={data} dec={dec} />}

              <h2>The prompt the model reads</h2>
              <p>
                Rendered from the {TEMPLATE.T} token ids that requestOf returns, with fixtures/template/vocab_subset.json. Fields, the
                verdict and the domain separator are highlighted. Template status:{' '}
                <strong>{isDraft() ? 'DRAFT, not frozen until M1 check 5 passes' : 'frozen'}</strong>.
              </p>
              {dec && <FieldsTable data={data} dec={dec} />}
              <pre className="prompt" data-testid="decoded-prompt">
                {segments.map((s, i) => (
                  <SegmentView key={i} s={s} />
                ))}
              </pre>
              <Note>
                Range r:e = {TEMPLATE.r}:{TEMPLATE.e}. Layout A: prompt at 0 to {TEMPLATE.P - 1}, verdict at {TEMPLATE.P}, end token at {TEMPLATE.P + 1},
                domain separator at {TEMPLATE.fields.chainId.position} to {TEMPLATE.fields.withdrawalId.position + TEMPLATE.fields.withdrawalId.width - 1},
                then padding (docs/SPEC.md § 2.3).
              </Note>
              <ProofBox verdictRoute={row.verdict?.route} epochRoute={data.epochRoute} />
            </>
          )}
        </>
      )}
    </section>
  );
}
