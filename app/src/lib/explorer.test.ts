import { describe, expect, it } from 'vitest';
import { chainName, explorerUrl, rpcHost } from './explorer';

describe('explorer links', () => {
  it('links Sepolia to its explorer and Anvil to nothing', () => {
    expect(explorerUrl(11155111, 'tx', '0xab')).toBe('https://sepolia.etherscan.io/tx/0xab');
    expect(explorerUrl(31337, 'tx', '0xab')).toBeUndefined();
  });

  it('names the chains the demo runs on', () => {
    expect(chainName(31337)).toBe('Anvil devnet');
    expect(chainName(11155111)).toBe('Sepolia');
    expect(chainName(5)).toBe('Chain 5');
  });

  it('shows the host of an RPC URL only, never a key in its path', () => {
    expect(rpcHost('https://eth-sepolia.example.com/v2/secret-key')).toBe('eth-sepolia.example.com');
    expect(rpcHost('http://127.0.0.1:8545')).toBe('127.0.0.1:8545');
    expect(rpcHost('not a url')).toBe('the configured RPC');
  });
});
