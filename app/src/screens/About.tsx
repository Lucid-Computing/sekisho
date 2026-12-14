// About (#/about): plain-English overview of Sekisho, how this sandbox demo works, Sepolia measurements, and limits.
import { Block, ScreenHead } from '../ui/common';

const REPO = 'https://github.com/Lucid-Computing/sekisho';
const D1_TX = 'https://sepolia.etherscan.io/tx/0xb7c907dabafd40e8f03e93f0198fb332967af73340d03e5ab830fef53cd355c3';
const D2_TX = 'https://sepolia.etherscan.io/tx/0x4e54a0e13ad39d493ec2c07e71e435eec9ab152a100fd3ce2cebd6b0144ecad0';

const PIPELINE = [
  {
    n: '01',
    name: 'Request',
    what: 'You ask to withdraw. The gate reads the bridge balance, recent outflow, and recipient history from chain state and locks in a 1,024-token prompt.',
  },
  {
    n: '02',
    name: 'Maverick',
    what: 'Llama 4 Maverick reads that exact prompt and replies with a single token: CLEAN or FLAG.',
  },
  {
    n: '03',
    name: 'Proof',
    what: 'FlashProve produces an ~18.8 MB proof that Maverick picked that token. Too large for Ethereum calldata, so SP1 wraps its verifier into a 356-byte Groth16 proof.',
  },
  {
    n: '04',
    name: 'Gate',
    what: 'The contract rebuilds the prompt hash itself, checks the 356-byte proof on chain, and either pays out right away or locks the withdrawal.',
  },
] as const;

const RULES = [
  { cond: 'CLEAN with a verified proof (within 5% daily cap)', tag: 'gn', action: 'Paid out in the same transaction' },
  { cond: 'FLAG with a verified proof, or over the 5% cap', tag: 'rd', action: 'Locked for 7 days. The council can cancel it or release it early.' },
  { cond: 'No proof after 1 hour', tag: 'dim', action: 'Anyone can move it to the 7-day lock. An offline prover slows you down, never lets funds out.' },
] as const;

const METRICS = [
  {
    metric: 'Model weights hash',
    d1: 'c7982f8a…1f46',
    d2: 'c7982f8a…1f46',
    source: 'Quantised Llama 4 Maverick, reproduced on 1× H200 (4 Dec 2026)',
  },
  {
    metric: 'FlashProve proof',
    d1: '18.76 MB',
    d2: '18.77 MB',
    source: 'Exact-match policy, 146 s for 6 proofs on 1× H200 (7 Dec 2026)',
  },
  {
    metric: 'SP1 Groth16 wrap',
    d1: '356 B (87.4 min)',
    d2: '356 B (60.4 min)',
    source: '~280B cycles, ~108.6 PROVE each on Succinct (8 Dec 2026)',
  },
  {
    metric: 'Sepolia verification',
    d1: '748,509 gas',
    d2: '311,721 gas',
    source: 'Full submitVerdict tx on Sepolia, Amsterdam fork (9 Dec 2026)',
    d1Url: D1_TX,
    d2Url: D2_TX,
  },
] as const;

const LIMITS = [
  [
    'Not a production bridge',
    'Sekisho is a research demo showing how a contract can bind an AI verdict to chain state and reject any mismatch. Do not put real money behind this detector.',
  ],
  [
    'Precomputed, not live',
    'Wrapping took 60 to 87 minutes on Succinct, longer than the 1-hour grace window, so this demo replays proofs generated ahead of time.',
  ],
  [
    'Quantised model & C++ verifier',
    'FlashProve proves a fixed-point integer model, not floating-point weights. Its soundness proof is in Lean, while SP1 runs the C++ verifier tested against it.',
  ],
  [
    'Public weights',
    'Anyone can probe Maverick offline to hunt for blind spots. The 5% daily cap and 7-day council lock sit in plain Solidity, independent of the model.',
  ],
  [
    'ZK stack assumptions',
    'Wrapping adds SP1 soundness, Groth16 setup, and BN254 assumptions (not post-quantum). The wrapper glue was AI-reviewed, not human-audited.',
  ],
] as const;

export function AboutScreen() {
  return (
    <section data-testid="about-screen">
      <ScreenHead
        name={<a href="#/">← Back</a>}
        title="Sekisho 関所"
        actions={
          <div className="cluster">
            <a className="btn small solid" href="#/">
              Try the demo
            </a>
            <a className="btn small" href={REPO} target="_blank" rel="noreferrer">
              GitHub ↗
            </a>
          </div>
        }
      >
        A bridge that only releases withdrawals right away if Llama 4 Maverick calls them clean and a Solidity contract verifies the proof of that inference. Anything flagged, over the 5% daily cap, or unproved waits 7 days for the security council.
      </ScreenHead>

      <Block label="How it works">
        <div className="pipe">
          {PIPELINE.map((p) => (
            <div className="pstep" key={p.n}>
              <div className="lab">
                <b>{p.n}</b> {p.name}
              </div>
              <p>{p.what}</p>
            </div>
          ))}
        </div>
        <div className="rules">
          {RULES.map((r) => (
            <div className="rule" key={r.cond}>
              <span className={`rtag ${r.tag}`}>{r.cond}</span>
              <span>{r.action}</span>
            </div>
          ))}
        </div>
      </Block>

      <Block label="This demo">
        <dl className="kv">
          <div>
            <dt>Runs in your browser</dt>
            <dd>
              This tab runs a local EVM (<code>@ethereumjs/vm</code>) loaded with the exact contracts deployed on Sepolia. Nothing leaves your browser, and the demo wallet needs no keys.
            </dd>
          </div>
          <div>
            <dt>Real proofs, replayed</dt>
            <dd>
              Proving Maverick and wrapping in SP1 takes over an hour, so live proving does not run here. <b>Normal withdrawal</b> (1.5 mWETH) and <b>Drain attack</b> (150 mWETH) replay real Sepolia proofs that the sandbox verifies on chain through <code>ZkVmVerifier</code>.
            </dd>
          </div>
          <div>
            <dt>Try breaking it</dt>
            <dd>
              Open <b>Details</b> on any withdrawal to edit individual tokens in the 1,024-token prompt and watch the claim hash break in real time, or send a tampered proof to the gate. See <a href="#/runs">Runs</a> for the raw Sepolia transactions.
            </dd>
          </div>
        </dl>
      </Block>

      <Block label="Measured on Sepolia">
        <div className="scroll-x">
          <table className="record">
            <thead>
              <tr>
                <th scope="col">Metric</th>
                <th scope="col">D1 Normal (CLEAN)</th>
                <th scope="col">D2 Drain (FLAG)</th>
                <th scope="col">Conditions</th>
              </tr>
            </thead>
            <tbody>
              {METRICS.map((m) => (
                <tr key={m.metric}>
                  <th scope="row">{m.metric}</th>
                  <td className="v">
                    {'d1Url' in m ? (
                      <a href={m.d1Url} target="_blank" rel="noreferrer">
                        {m.d1} ↗
                      </a>
                    ) : (
                      m.d1
                    )}
                  </td>
                  <td className="v">
                    {'d2Url' in m ? (
                      <a href={m.d2Url} target="_blank" rel="noreferrer">
                        {m.d2} ↗
                      </a>
                    ) : (
                      m.d2
                    )}
                  </td>
                  <td className="muted">{m.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Block>

      <Block label="Limits">
        <dl className="kv">
          {LIMITS.map(([head, body]) => (
            <div key={head}>
              <dt>{head}</dt>
              <dd>{body}</dd>
            </div>
          ))}
        </dl>
        <p className="note">
          Built by{' '}
          <a href="https://lucidcomputing.ai" target="_blank" rel="noreferrer">
            Lucid Computing
          </a>
          {' / '}
          <a href={`${REPO}/blob/main/docs/SPEC.md`} target="_blank" rel="noreferrer">
            Spec ↗
          </a>
          {' / '}
          <a href={`${REPO}#related-work`} target="_blank" rel="noreferrer">
            Prior work ↗
          </a>
        </p>
      </Block>
    </section>
  );
}
