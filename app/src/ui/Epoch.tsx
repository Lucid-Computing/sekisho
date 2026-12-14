// What an epoch pins: the model, its configuration files, the policy, the codec, the template and the verifier.
import type { Hex } from 'viem';
import { isPlaceholderConfigHash, isPlaceholderModelId } from '../lib/claims';
import type { EpochView } from '../state/request';
import { Full, Hash } from './common';

export function ModelId({ value }: { value: Hex }) {
  return (
    <>
      <Full value={value} testId="model-id" />
      {isPlaceholderModelId(value) && (
        <>
          {' '}
          <span className="tag route-mock" data-testid="model-placeholder">
            Placeholder (Anvil only): no model committed yet
          </span>
        </>
      )}
    </>
  );
}

export function ConfigHash({ value }: { value: Hex }) {
  return (
    <>
      <Full value={value} />
      {isPlaceholderConfigHash(value) && (
        <>
          {' '}
          <span className="tag route-mock">Placeholder (Anvil only)</span>
        </>
      )}
    </>
  );
}

export function EpochFields({ e, route }: { e: EpochView; route?: string }) {
  return (
    <dl className="kv">
      <div>
        <dt>Model ID</dt>
        <dd>
          <ModelId value={e.modelId} />
        </dd>
      </div>
      <div>
        <dt>Config hash</dt>
        <dd>
          <ConfigHash value={e.configHash} />
        </dd>
      </div>
      <div>
        <dt>Policy</dt>
        <dd className="v">{e.policy === 1 ? '1 (exact match)' : `${e.policy} (not exact match: refused by SekishoConfig)`}</dd>
      </div>
      <div>
        <dt>Codec</dt>
        <dd>
          <Hash value={e.codec} kind="address" />
        </dd>
      </div>
      <div>
        <dt>Template hash</dt>
        <dd>
          <Full value={e.templateHash} />
        </dd>
      </div>
      <div>
        <dt>Verifier</dt>
        <dd>
          <Hash value={e.verifier} kind="address" />
          {route !== undefined && <span className="muted"> route "{route}"</span>}
        </dd>
      </div>
    </dl>
  );
}
