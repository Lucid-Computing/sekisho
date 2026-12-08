import type { Address, Hex } from 'viem';
import { isPlaceholderConfigHash, isPlaceholderModelId } from '../lib/claims';
import { Full, Hash } from './common';

export interface EpochView {
  modelId: Hex;
  configHash: Hex;
  policy: number;
  codec: Address;
  templateHash: Hex;
  verifier: Address;
}

export function ModelId({ value }: { value: Hex }) {
  return (
    <span>
      <Full value={value} testId="model-id" />
      {isPlaceholderModelId(value) && (
        <span className="badge route-mock" data-testid="model-placeholder">
          placeholder (Anvil only): no model committed yet
        </span>
      )}
    </span>
  );
}

export function ConfigHash({ value }: { value: Hex }) {
  return (
    <span>
      <Full value={value} />
      {isPlaceholderConfigHash(value) && <span className="badge route-mock">placeholder (Anvil only)</span>}
    </span>
  );
}

export function EpochFields({ e, route }: { e: EpochView; route?: string }) {
  return (
    <dl className="kv">
      <dt>Model ID</dt>
      <dd>
        <ModelId value={e.modelId} />
      </dd>
      <dt>Config hash</dt>
      <dd>
        <ConfigHash value={e.configHash} />
      </dd>
      <dt>Policy</dt>
      <dd>{e.policy === 1 ? '1 (exact match)' : `${e.policy} (not exact match: refused by SekishoConfig)`}</dd>
      <dt>Codec</dt>
      <dd>
        <Hash value={e.codec} />
      </dd>
      <dt>Template hash</dt>
      <dd>
        <Full value={e.templateHash} />
      </dd>
      <dt>Verifier</dt>
      <dd>
        <Hash value={e.verifier} />
        {route !== undefined && <span className="muted"> route "{route}"</span>}
      </dd>
    </dl>
  );
}
