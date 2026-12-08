// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPromptCodec} from "./IPromptCodec.sol";
import {IInferenceVerifier} from "../verifier/IInferenceVerifier.sol";

/// @notice One immutable configuration epoch. SPEC § 2.4.
struct ConfigEpoch {
    bytes32 modelId; // FlashProve commitment ID
    bytes32 configHash; // keccak256 of policy.txt, KL.bin, layout.txt with their lengths
    uint8 policy; // must be 1 (exact match)
    IPromptCodec codec; // immutable prompt codec for this epoch
    bytes32 templateHash; // must equal codec.templateHash()
    IInferenceVerifier verifier; // verifier adapter for this epoch
}

/// @title SekishoConfig
/// @notice Append-only configuration epochs with delayed council updates. SPEC § 2.4.
/// @dev Epoch 0 comes from the constructor. Old epochs stay readable forever, so a withdrawal keeps the
/// claim and verifier of the epoch it was queued under.
contract SekishoConfig {
    /// @notice The only accepted acceptance policy: FlashProve exact match.
    uint8 public constant POLICY_EXACT_MATCH = 1;

    /// @notice The council: proposes and cancels configuration changes.
    address public immutable council;
    /// @notice Delay between a proposal and the earliest time it can be applied.
    uint64 public immutable CONFIG_DELAY;

    ConfigEpoch[] internal _epochs;
    ConfigEpoch internal _pending;
    uint64 internal _activatesAt; // 0 when no proposal is pending

    /// @notice The council proposed `config` as epoch `epochIndex`, applicable from `activatesAt`.
    event ConfigProposed(uint64 indexed epochIndex, uint64 activatesAt, ConfigEpoch config);
    /// @notice The council cancelled the pending proposal for epoch `epochIndex`.
    event ConfigCancelled(uint64 indexed epochIndex);
    /// @notice Epoch `epochIndex` is now current.
    event ConfigApplied(uint64 indexed epochIndex, ConfigEpoch config);

    /// @notice A required address is zero.
    error ZeroAddress();
    /// @notice A required parameter is zero.
    error ZeroParameter();
    /// @notice The caller is not the council.
    error NotCouncil();
    /// @notice The policy is not exact match.
    error BadPolicy(uint8 policy);
    /// @notice A required field of the epoch is zero or not a contract.
    error BadEpoch();
    /// @notice `templateHash` differs from `codec.templateHash()`.
    error TemplateMismatch(bytes32 expected, bytes32 actual);
    /// @notice A proposal is already pending.
    error ProposalPending();
    /// @notice No proposal is pending.
    error NoProposal();
    /// @notice The proposal's delay has not passed.
    error TooEarly(uint64 activatesAt);
    /// @notice No such epoch.
    error UnknownEpoch(uint64 epochIndex);

    /// @param council_ The council address.
    /// @param configDelay Delay before a proposal can be applied, in seconds.
    /// @param initial Epoch 0.
    constructor(address council_, uint64 configDelay, ConfigEpoch memory initial) {
        if (council_ == address(0)) revert ZeroAddress();
        if (configDelay == 0) revert ZeroParameter();
        _validate(initial);
        council = council_;
        CONFIG_DELAY = configDelay;
        _epochs.push(initial);
        emit ConfigApplied(0, initial);
    }

    /// @notice Index of the current epoch.
    /// @return The current epoch index.
    function currentEpoch() external view returns (uint64) {
        // forge-lint: disable-next-line(unsafe-typecast) the epoch count only grows by one per delayed proposal
        return uint64(_epochs.length - 1);
    }

    /// @notice Read epoch `epochIndex`; reverts if it does not exist.
    /// @param epochIndex The epoch index.
    /// @return The epoch.
    function epoch(uint64 epochIndex) external view returns (ConfigEpoch memory) {
        if (epochIndex >= _epochs.length) revert UnknownEpoch(epochIndex);
        return _epochs[epochIndex];
    }

    /// @notice The pending proposal, if any.
    /// @return config The proposed epoch (zero if none).
    /// @return activatesAt Earliest apply time, or 0 if no proposal is pending.
    function pendingConfig() external view returns (ConfigEpoch memory config, uint64 activatesAt) {
        return (_pending, _activatesAt);
    }

    /// @notice Propose a new epoch. Applicable after `CONFIG_DELAY`. At most one proposal at a time.
    /// @param next The proposed epoch. Policy must be 1; templateHash must equal next.codec.templateHash().
    function proposeConfig(ConfigEpoch calldata next) external {
        if (msg.sender != council) revert NotCouncil();
        if (_activatesAt != 0) revert ProposalPending();
        _validate(next);
        // forge-lint: disable-next-line(unsafe-typecast) timestamps fit in uint64
        uint64 activatesAt = uint64(block.timestamp) + CONFIG_DELAY;
        _pending = next;
        _activatesAt = activatesAt;
        // forge-lint: disable-next-line(unsafe-typecast) the epoch count only grows by one per delayed proposal
        emit ConfigProposed(uint64(_epochs.length), activatesAt, next);
    }

    /// @notice Cancel the pending proposal.
    function cancelProposal() external {
        if (msg.sender != council) revert NotCouncil();
        if (_activatesAt == 0) revert NoProposal();
        delete _pending;
        delete _activatesAt;
        // forge-lint: disable-next-line(unsafe-typecast) the epoch count only grows by one per delayed proposal
        emit ConfigCancelled(uint64(_epochs.length));
    }

    /// @notice Append the pending proposal as the new current epoch. Anyone can call it once the delay passed.
    /// @dev Checks again that the codec's template hash matches.
    function applyConfig() external {
        uint64 activatesAt = _activatesAt;
        if (activatesAt == 0) revert NoProposal();
        if (block.timestamp < activatesAt) revert TooEarly(activatesAt);
        ConfigEpoch memory next = _pending;
        _checkTemplate(next);
        delete _pending;
        delete _activatesAt;
        _epochs.push(next);
        // forge-lint: disable-next-line(unsafe-typecast) the epoch count only grows by one per delayed proposal
        emit ConfigApplied(uint64(_epochs.length - 1), next);
    }

    function _validate(ConfigEpoch memory c) internal view {
        if (c.policy != POLICY_EXACT_MATCH) revert BadPolicy(c.policy);
        if (c.modelId == bytes32(0) || c.configHash == bytes32(0) || c.templateHash == bytes32(0)) revert BadEpoch();
        if (address(c.codec).code.length == 0 || address(c.verifier).code.length == 0) revert BadEpoch();
        _checkTemplate(c);
    }

    function _checkTemplate(ConfigEpoch memory c) internal view {
        bytes32 actual = c.codec.templateHash();
        if (actual != c.templateHash) revert TemplateMismatch(c.templateHash, actual);
    }
}
