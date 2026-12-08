// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {MockToken} from "../src/test/MockToken.sol";
import {MockRollupBridge} from "../src/bridge/MockRollupBridge.sol";
import {SekishoGate} from "../src/gate/SekishoGate.sol";
import {SekishoConfig, ConfigEpoch} from "../src/gate/SekishoConfig.sol";
import {IPromptCodec} from "../src/gate/IPromptCodec.sol";
import {IInferenceVerifier} from "../src/verifier/IInferenceVerifier.sol";
import {MockVerifier} from "../src/verifier/MockVerifier.sol";
import {ZkVmVerifier} from "../src/verifier/ZkVmVerifier.sol";
import {ISP1Verifier, ISP1VerifierWithHash} from "sp1-contracts/ISP1Verifier.sol";
import {ISP1VerifierGateway} from "sp1-contracts/ISP1VerifierGateway.sol";
import {SP1MockVerifier} from "sp1-contracts/SP1MockVerifier.sol";
import {SP1Verifier as SP1VerifierGroth16} from "sp1-contracts/v6.1.0/SP1VerifierGroth16.sol";
import {PromptCodec} from "../src/gate/PromptCodec.sol";
import {Create3Factory} from "../src/deploy/Create3Factory.sol";

/// @title Deploy
/// @notice Deploys mock tokens, bridge, config, gate, the PromptCodec and a verifier. SPEC § 8.
/// @dev Refuses MockVerifier on any chain but Anvil, an empty council, zero parameters, LOCK not above GRACE,
/// and environment values that do not fit their type. Epoch 0 pins the codec's own template hash. Creation
/// order is fixed (see `deploy`): on a fresh Anvil with account 0 as the deployer the addresses are
/// deterministic, and fixtures/scenarios pin the gate address that results.
/// VERIFIER=zkvm deploys ZkVmVerifier in the verifier's place in that order, so the gate keeps its address. When
/// SP1_VERIFIER is not given, SP1's Groth16 verifier is created last, after the gate, at the address ZkVmVerifier
/// was given; the script checks the prediction.
/// Outside Anvil the zkvm path also refuses: an SP1_VERIFIER that is SP1's own SP1MockVerifier (it accepts an
/// empty proof for any claim), an SP1_VERIFIER that is neither SP1's v6.1.0 Groth16 verifier nor a gateway with
/// an unfrozen route to it (the guest's proofs would always fail), and a known test program key (a guest that
/// commits whatever it is given, or the test build of the aggregation guest).
/// CREATE3_LABEL deploys every contract through Create3Factory instead, at an address set only by the deployer's
/// address, the label and the contract's name (`create3Address`): not by the deployer's nonce, the creation order or
/// the constructor arguments. The public demo uses it so that its gates land at the addresses the scenario fixtures
/// and their proofs pin (fixtures/scenarios/sepolia), on Sepolia and on a local fork of it alike. The script creates
/// the factory first if it is missing, through the deterministic deployment proxy, and checks every address.
/// Environment:
///   PRIVATE_KEY      deployer key (required)
///   COUNCIL          council address (required outside Anvil; Anvil default: the deployer)
///   OPERATOR         bridge operator (default: the deployer)
///   CODEC            IPromptCodec address (default: deploy the real PromptCodec)
///   VERIFIER         IInferenceVerifier address, or "zkvm" (default: deploy MockVerifier, Anvil only)
///   SP1_PROGRAM_VKEY bytes32 guest program key (required with VERIFIER=zkvm)
///   SP1_VERIFIER     ISP1Verifier address for VERIFIER=zkvm (default: deploy SP1's v6.1.0 Groth16 verifier)
///   MODEL_ID, CONFIG_HASH   bytes32 (required outside Anvil; Anvil default: labelled placeholders)
///   LOCK_SECONDS, GRACE_SECONDS, CONFIG_DELAY_SECONDS, FAST_CAP_BPS   (defaults: 7 days, 1 hour, 7 days, 500)
///   CREATE3_LABEL    salt label for the CREATE3 path, e.g. "sepolia-D1-v1" (default: empty, nonce-based creates)
///   DEPLOYMENTS_OUT  JSON output path (default: ../deployments/<chainid>.json)
contract Deploy is Script {
    uint256 internal constant ANVIL_CHAIN_ID = 31337;
    bytes32 internal constant ROUTE_MOCK = "mock";
    bytes32 internal constant PLACEHOLDER_MODEL_ID = keccak256("sekisho.placeholder.model-id.anvil-only");
    bytes32 internal constant PLACEHOLDER_CONFIG_HASH = keccak256("sekisho.placeholder.config-hash.anvil-only");
    /// @dev Program key of the tiny test guest of S1-results (contracts/test/verifier/Groth16D1Fixture.sol). It
    /// commits whatever digest it is given and checks nothing, so a proof of it can carry any claim.
    /// @dev VERIFIER_HASH() of SP1's v6.1.0 Groth16 verifier (sp1-contracts v6.1.1, v6.1.0/SP1VerifierGroth16.sol).
    /// Its first 4 bytes are the selector every v6.1.0 Groth16 proof starts with. Deploy.t.sol checks it.
    bytes32 public constant SP1_V610_GROTH16_VERIFIER_HASH =
        0x4388a21c687fdd5f218d7e3d13190cac4c5355818d3605fd5fb811df468ee696;
    bytes32 public constant TINY_TEST_PROGRAM_VKEY = 0x004f2b2ffa8457b6a561db7e86d80b17c4ba2c5cc21553e373bf1eedd0b70310;
    /// @dev Program key of the production aggregation guest (wrapper/guest), built reproducibly in linux/amd64 by
    /// wrapper/scripts/build-guest-reproducible.sh: ELF sha256 83e8e923...021b. Outside Anvil the script deploys
    /// ZkVmVerifier with this key only. A guest change gives a new key: rebuild, review, then update this line.
    bytes32 public constant PRODUCTION_PROGRAM_VKEY =
        0x0018dc82fc9c39b2670d1b0af642f7c0e07a6ce1b2a7319fcf7f7a654ef8fd3a;
    /// @dev Program key of the TEST build of the aggregation guest (cargo feature `allow-full-reply`, which also
    /// accepts e = T), from the same reproducible build: ELF sha256 a66aa238...1c7e.
    bytes32 public constant TEST_AGG_PROGRAM_VKEY = 0x0001f39f580c9354932370692637ee115600ddaaf4ccf702914214635b04eff3;
    /// @notice CREATE2 salt of Create3Factory under the deterministic deployment proxy (CREATE2_FACTORY).
    bytes32 public constant CREATE3_FACTORY_SALT = keccak256("sekisho.create3-factory.v1");
    /// @notice keccak256 of Create3Factory's creation code. Its address, and so every CREATE3 address, follows from
    /// it. Deploy.t.sol checks the compiled code still has this hash: the factory is frozen.
    bytes32 public constant CREATE3_FACTORY_INITCODE_HASH =
        0xe8410fbea1ec26fbb15038e6dcad9c65074c859376f308d10ccd7922490bd37d;

    struct Params {
        address deployer; // the address that sends the create transactions
        address council;
        address operator;
        address codec; // 0: deploy PromptCodec
        address verifier; // 0: deploy MockVerifier (Anvil only)
        bytes32 modelId; // 0: placeholder (Anvil only)
        bytes32 configHash; // 0: placeholder (Anvil only)
        uint64 lock;
        uint64 grace;
        uint64 configDelay;
        uint16 fastCapBps;
    }

    /// @notice The SP1 proof route (VERIFIER=zkvm). Kept apart from Params so callers of `deploy(Params)` are
    /// unchanged.
    struct ZkVmParams {
        bool enabled; // deploy ZkVmVerifier as the epoch-0 verifier
        address sp1Verifier; // 0: deploy SP1's v6.1.0 Groth16 verifier after the gate
        bytes32 programVKey; // the guest program's SP1 verifying key, must be non-zero
    }

    /// @notice The CREATE3 path (CREATE3_LABEL). Kept apart so callers of `deploy(Params, ZkVmParams)` are unchanged.
    struct Create3Params {
        bool enabled; // deploy through Create3Factory
        string label; // the salt label; every address depends on it and on the deployer only
    }

    struct Deployment {
        address weth;
        address usdc;
        address bridge;
        address config;
        address gate;
        address codec;
        address verifier;
        address council;
        address operator;
        address sp1Verifier; // 0 unless VERIFIER=zkvm
        bytes32 programVKey; // 0 unless VERIFIER=zkvm
    }

    error EmptyCouncil();
    error ZeroOperator();
    error ZeroParameter(string name);
    error ParameterOutOfRange(string name, uint256 value);
    error LockNotAboveGrace(uint64 lock, uint64 grace);
    error MockVerifierOutsideAnvil(uint256 chainId);
    error PlaceholderOutsideAnvil(string name);
    error GatePredictionFailed(address predicted, address actual);
    error ZkVmWithVerifierAddress(address verifier);
    error MissingProgramVKey();
    error NoCode(string name, address account);
    error Sp1VerifierPredictionFailed(address predicted, address actual);
    error Sp1MockVerifierOutsideAnvil(address sp1Verifier);
    error Sp1VerifierNotV610(address sp1Verifier);
    error TestProgramKeyOutsideAnvil(bytes32 programVKey);
    error UnknownProgramKeyOutsideAnvil(bytes32 programVKey);
    error EmptyCreate3Label();
    error Create3FactoryCodeChanged(bytes32 initCodeHash);
    error Create3FactoryFailed(address predicted);
    error Create3PredictionFailed(string name, address predicted, address actual);

    /// @notice Entry point for `forge script`. Reads the environment, broadcasts, writes the JSON.
    function run() external returns (Deployment memory d) {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        Params memory p = readParams(vm.addr(pk));
        ZkVmParams memory z = readZkVmParams();
        Create3Params memory c = readCreate3Params();
        vm.startBroadcast(pk);
        d = deploy(p, z, c);
        vm.stopBroadcast();
        _log(d);
        _write(d, vm.envOr("DEPLOYMENTS_OUT", string.concat("../deployments/", vm.toString(block.chainid), ".json")));
    }

    /// @notice Read the deployment parameters from the environment. Refuses durations above uint64 and a cap
    /// above uint16 instead of letting the cast wrap them to another value.
    /// @param deployer The address that will send the create transactions.
    /// @return p The parameters, not yet checked by `deploy`.
    function readParams(address deployer) public view returns (Params memory p) {
        bool anvil = block.chainid == ANVIL_CHAIN_ID;
        p = Params({
            deployer: deployer,
            council: anvil ? vm.envOr("COUNCIL", deployer) : vm.envOr("COUNCIL", address(0)),
            operator: vm.envOr("OPERATOR", deployer),
            codec: vm.envOr("CODEC", address(0)),
            verifier: parseVerifier(vm.envOr("VERIFIER", string(""))),
            modelId: vm.envOr("MODEL_ID", bytes32(0)),
            configHash: vm.envOr("CONFIG_HASH", bytes32(0)),
            lock: toUint64("LOCK_SECONDS", vm.envOr("LOCK_SECONDS", uint256(7 days))),
            grace: toUint64("GRACE_SECONDS", vm.envOr("GRACE_SECONDS", uint256(1 hours))),
            configDelay: toUint64("CONFIG_DELAY_SECONDS", vm.envOr("CONFIG_DELAY_SECONDS", uint256(7 days))),
            fastCapBps: toUint16("FAST_CAP_BPS", vm.envOr("FAST_CAP_BPS", uint256(500)))
        });
    }

    /// @notice Read the SP1 route parameters from the environment. Enabled only by VERIFIER=zkvm.
    /// @return z The parameters, not yet checked by `deploy`.
    function readZkVmParams() public view returns (ZkVmParams memory z) {
        if (!isZkVm(vm.envOr("VERIFIER", string("")))) return z;
        z.enabled = true;
        z.sp1Verifier = vm.envOr("SP1_VERIFIER", address(0));
        z.programVKey = vm.envOr("SP1_PROGRAM_VKEY", bytes32(0));
    }

    /// @notice Read the CREATE3 parameters from the environment. Enabled by a non-empty CREATE3_LABEL.
    /// @return c The parameters.
    function readCreate3Params() public view returns (Create3Params memory c) {
        c.label = vm.envOr("CREATE3_LABEL", string(""));
        c.enabled = bytes(c.label).length != 0;
    }

    /// @notice Whether the VERIFIER value selects the SP1 route.
    /// @param raw The VERIFIER value.
    /// @return True for "zkvm".
    function isZkVm(string memory raw) public pure returns (bool) {
        return keccak256(bytes(raw)) == keccak256("zkvm");
    }

    /// @notice The verifier address a VERIFIER value names: 0 when empty (the MockVerifier default) or "zkvm"
    /// (the SP1 route, see `readZkVmParams`), else the address it parses to. Anything else reverts.
    /// @param raw The VERIFIER value.
    /// @return The verifier address, or 0.
    function parseVerifier(string memory raw) public pure returns (address) {
        if (bytes(raw).length == 0 || isZkVm(raw)) return address(0);
        return vm.parseAddress(raw);
    }

    /// @notice `value` as a uint64, or revert `ParameterOutOfRange(name, value)` if it does not fit.
    /// @param name The environment variable, for the error.
    /// @param value The value read.
    /// @return The same value as a uint64.
    function toUint64(string memory name, uint256 value) public pure returns (uint64) {
        if (value > type(uint64).max) revert ParameterOutOfRange(name, value);
        // forge-lint: disable-next-line(unsafe-typecast) checked above
        return uint64(value);
    }

    /// @notice `value` as a uint16, or revert `ParameterOutOfRange(name, value)` if it does not fit.
    /// @param name The environment variable, for the error.
    /// @param value The value read.
    /// @return The same value as a uint16.
    function toUint16(string memory name, uint256 value) public pure returns (uint16) {
        if (value > type(uint16).max) revert ParameterOutOfRange(name, value);
        // forge-lint: disable-next-line(unsafe-typecast) checked above
        return uint16(value);
    }

    /// @notice Check `p` and deploy the stack with the verifier `p` names (MockVerifier on Anvil by default).
    /// Callers broadcast as `p.deployer` (or are `p.deployer`).
    /// @param p Deployment parameters.
    /// @return d The deployed addresses.
    function deploy(Params memory p) public returns (Deployment memory d) {
        ZkVmParams memory none;
        return deploy(p, none);
    }

    /// @notice Check `p` and `z` and deploy the stack. With `z.enabled`, the epoch-0 verifier is a new
    /// ZkVmVerifier; otherwise this is `deploy(p)`. Callers broadcast as `p.deployer` (or are `p.deployer`).
    /// @param p Deployment parameters.
    /// @param z The SP1 route parameters.
    /// @return d The deployed addresses.
    function deploy(Params memory p, ZkVmParams memory z) public returns (Deployment memory d) {
        Create3Params memory none;
        return deploy(p, z, none);
    }

    /// @notice Check `p`, `z` and `c` and deploy the stack. With `c.enabled`, every contract goes through
    /// Create3Factory at `create3Address(p.deployer, c.label, name)`; otherwise this is `deploy(p, z)`.
    /// Callers broadcast as `p.deployer` (or are `p.deployer`).
    /// @param p Deployment parameters.
    /// @param z The SP1 route parameters.
    /// @param c The CREATE3 parameters.
    /// @return d The deployed addresses.
    function deploy(Params memory p, ZkVmParams memory z, Create3Params memory c) public returns (Deployment memory d) {
        _check(p, z);
        if (c.enabled) return _deployCreate3(p, z, c);
        return _deployNonce(p, z);
    }

    /// @dev Every refusal of `deploy`, before anything is created.
    function _check(Params memory p, ZkVmParams memory z) internal view {
        bool anvil = block.chainid == ANVIL_CHAIN_ID;
        if (p.council == address(0)) revert EmptyCouncil();
        if (p.operator == address(0)) revert ZeroOperator();
        if (p.lock == 0) revert ZeroParameter("LOCK");
        if (p.grace == 0) revert ZeroParameter("GRACE");
        if (p.configDelay == 0) revert ZeroParameter("CONFIG_DELAY");
        if (p.fastCapBps == 0) revert ZeroParameter("FAST_CAP_BPS");
        // The gate refuses it too; checking here names the problem before anything is deployed.
        if (p.lock <= p.grace) revert LockNotAboveGrace(p.lock, p.grace);
        if (z.enabled) {
            if (p.verifier != address(0)) revert ZkVmWithVerifierAddress(p.verifier);
            if (z.programVKey == bytes32(0)) revert MissingProgramVKey();
            if (z.sp1Verifier != address(0) && z.sp1Verifier.code.length == 0) {
                revert NoCode("SP1_VERIFIER", z.sp1Verifier);
            }
        }
        if (!anvil) {
            if (p.verifier == address(0) && !z.enabled) revert MockVerifierOutsideAnvil(block.chainid);
            if (p.verifier != address(0) && IInferenceVerifier(p.verifier).route() == ROUTE_MOCK) {
                revert MockVerifierOutsideAnvil(block.chainid);
            }
            if (p.modelId == bytes32(0)) revert PlaceholderOutsideAnvil("MODEL_ID");
            if (p.configHash == bytes32(0)) revert PlaceholderOutsideAnvil("CONFIG_HASH");
            if (z.enabled) {
                if (isTestProgramKey(z.programVKey)) revert TestProgramKeyOutsideAnvil(z.programVKey);
                if (z.sp1Verifier != address(0)) checkSp1Verifier(z.sp1Verifier);
                if (z.programVKey != PRODUCTION_PROGRAM_VKEY) revert UnknownProgramKeyOutsideAnvil(z.programVKey);
            }
        }
    }

    /// @dev The nonce-based path: plain creates in a fixed order.
    function _deployNonce(Params memory p, ZkVmParams memory z) internal returns (Deployment memory d) {
        // Creation order (deployer nonce n to n + 6): mWETH, mUSDC, codec, verifier, config, bridge, gate.
        // fixtures/scenarios pin the gate address this order gives on a fresh Anvil; keep them in step.
        // VERIFIER=zkvm without SP1_VERIFIER adds SP1's Groth16 verifier as the 8th create, after the gate.
        d.council = p.council;
        d.operator = p.operator;
        d.weth = address(new MockToken("Mock Wrapped Ether", "mWETH", 18));
        d.usdc = address(new MockToken("Mock USD Coin", "mUSDC", 6));
        d.codec = p.codec == address(0) ? address(new PromptCodec()) : p.codec;
        if (z.enabled) {
            d.programVKey = z.programVKey;
            // SP1's verifier does not exist yet. The next creates are this ZkVmVerifier, config, bridge and gate,
            // so SP1's verifier is the create after those four.
            d.sp1Verifier = z.sp1Verifier != address(0)
                ? z.sp1Verifier
                : vm.computeCreateAddress(p.deployer, vm.getNonce(p.deployer) + 4);
            d.verifier = address(new ZkVmVerifier(ISP1Verifier(d.sp1Verifier), z.programVKey));
        } else {
            d.verifier = p.verifier == address(0) ? address(new MockVerifier()) : p.verifier;
        }

        IPromptCodec codec = IPromptCodec(d.codec);
        ConfigEpoch memory e0 = ConfigEpoch({
            modelId: p.modelId == bytes32(0) ? PLACEHOLDER_MODEL_ID : p.modelId,
            configHash: p.configHash == bytes32(0) ? PLACEHOLDER_CONFIG_HASH : p.configHash,
            policy: 1,
            codec: codec,
            templateHash: codec.templateHash(),
            verifier: IInferenceVerifier(d.verifier)
        });
        d.config = address(new SekishoConfig(p.council, p.configDelay, e0));

        address[] memory tokens = new address[](2);
        tokens[0] = d.weth; // tokenIndex 0
        tokens[1] = d.usdc; // tokenIndex 1
        // The bridge needs the gate's address and the gate checks the bridge points back to it.
        address predicted = vm.computeCreateAddress(p.deployer, vm.getNonce(p.deployer) + 1);
        d.bridge = address(new MockRollupBridge(p.operator, predicted, tokens));
        d.gate = address(new SekishoGate(d.bridge, SekishoConfig(d.config), p.lock, p.grace, p.fastCapBps));
        if (d.gate != predicted) revert GatePredictionFailed(predicted, d.gate);
        if (z.enabled && z.sp1Verifier == address(0)) {
            address sp1 = address(new SP1VerifierGroth16());
            if (sp1 != d.sp1Verifier) revert Sp1VerifierPredictionFailed(d.sp1Verifier, sp1);
        }
    }

    /// @dev What every CREATE3 create needs, in one place (keeps `_deployCreate3` under the stack limit).
    struct C3 {
        Create3Factory factory;
        address deployer;
        string label;
    }

    /// @dev The CREATE3 path. Each create lands at `create3Address(p.deployer, c.label, name)`, checked.
    function _deployCreate3(Params memory p, ZkVmParams memory z, Create3Params memory c)
        internal
        returns (Deployment memory d)
    {
        if (bytes(c.label).length == 0) revert EmptyCreate3Label();
        C3 memory k = C3(Create3Factory(ensureCreate3Factory()), p.deployer, c.label);
        d.council = p.council;
        d.operator = p.operator;
        bytes memory token = type(MockToken).creationCode;
        d.weth = _create3(k, "weth", abi.encodePacked(token, abi.encode("Mock Wrapped Ether", "mWETH", uint8(18))));
        d.usdc = _create3(k, "usdc", abi.encodePacked(token, abi.encode("Mock USD Coin", "mUSDC", uint8(6))));
        d.codec = p.codec == address(0) ? _create3(k, "codec", type(PromptCodec).creationCode) : p.codec;
        if (z.enabled) {
            d.programVKey = z.programVKey;
            d.sp1Verifier = z.sp1Verifier != address(0)
                ? z.sp1Verifier
                : _create3(k, "sp1-verifier", type(SP1VerifierGroth16).creationCode);
            d.verifier = _create3(
                k,
                "verifier",
                abi.encodePacked(type(ZkVmVerifier).creationCode, abi.encode(d.sp1Verifier, d.programVKey))
            );
        } else {
            d.verifier =
                p.verifier == address(0) ? _create3(k, "verifier", type(MockVerifier).creationCode) : p.verifier;
        }
        d.config = _create3(k, "config", abi.encodePacked(type(SekishoConfig).creationCode, _configArgs(p, d)));
        address[] memory tokens = new address[](2);
        tokens[0] = d.weth; // tokenIndex 0
        tokens[1] = d.usdc; // tokenIndex 1
        // The bridge needs the gate's address; with CREATE3 it is known before either exists.
        bytes memory bridgeArgs = abi.encode(p.operator, create3Address(p.deployer, c.label, "gate"), tokens);
        d.bridge = _create3(k, "bridge", abi.encodePacked(type(MockRollupBridge).creationCode, bridgeArgs));
        bytes memory gateArgs = abi.encode(d.bridge, d.config, p.lock, p.grace, p.fastCapBps);
        d.gate = _create3(k, "gate", abi.encodePacked(type(SekishoGate).creationCode, gateArgs));
    }

    /// @dev SekishoConfig's constructor arguments: epoch 0 as the nonce path builds it.
    function _configArgs(Params memory p, Deployment memory d) internal view returns (bytes memory) {
        IPromptCodec codec = IPromptCodec(d.codec);
        ConfigEpoch memory e0 = ConfigEpoch({
            modelId: p.modelId == bytes32(0) ? PLACEHOLDER_MODEL_ID : p.modelId,
            configHash: p.configHash == bytes32(0) ? PLACEHOLDER_CONFIG_HASH : p.configHash,
            policy: 1,
            codec: codec,
            templateHash: codec.templateHash(),
            verifier: IInferenceVerifier(d.verifier)
        });
        return abi.encode(p.council, p.configDelay, e0);
    }

    /// @dev Create `initCode` through the factory under `create3Salt(k.label, name)` and check its address.
    function _create3(C3 memory k, string memory name, bytes memory initCode) internal returns (address a) {
        address want = create3Address(k.deployer, k.label, name);
        a = k.factory.deploy(create3Salt(k.label, name), initCode);
        if (a != want) revert Create3PredictionFailed(name, want, a);
    }

    /// @notice The CREATE3 salt of contract `name` under `label`.
    /// @param label The CREATE3_LABEL.
    /// @param name The contract's name in the stack: weth, usdc, codec, sp1-verifier, verifier, config, bridge, gate.
    /// @return The salt passed to Create3Factory.deploy.
    function create3Salt(string memory label, string memory name) public pure returns (bytes32) {
        return keccak256(abi.encodePacked("sekisho/", label, "/", name));
    }

    /// @notice Create3Factory's address: CREATE2 by the deterministic deployment proxy with the pinned salt and code.
    /// @return The factory address, on any chain that has the proxy.
    function create3Factory() public pure returns (address) {
        return vm.computeCreate2Address(CREATE3_FACTORY_SALT, CREATE3_FACTORY_INITCODE_HASH, CREATE2_FACTORY);
    }

    /// @notice Where the CREATE3 path puts contract `name` for `deployer` under `label`. Computed, so it holds before
    /// the factory or the contract exists. pipeline/sekisho/scenarios_gen.py computes the same.
    /// @param deployer The account that sends the deployment.
    /// @param label The CREATE3_LABEL.
    /// @param name The contract's name in the stack.
    /// @return The contract's address.
    function create3Address(address deployer, string memory label, string memory name) public pure returns (address) {
        bytes32 guarded = keccak256(abi.encode(deployer, create3Salt(label, name)));
        address proxy =
            vm.computeCreate2Address(guarded, keccak256(hex"67363d3d37363d34f03d5260086018f3"), create3Factory());
        return vm.computeCreateAddress(proxy, 1);
    }

    /// @notice Create3Factory, created through the deterministic deployment proxy if it is not there yet.
    /// @return f The factory's address.
    function ensureCreate3Factory() public returns (address f) {
        f = create3Factory();
        bytes memory code = type(Create3Factory).creationCode;
        if (keccak256(code) != CREATE3_FACTORY_INITCODE_HASH) revert Create3FactoryCodeChanged(keccak256(code));
        if (f.code.length != 0) return f;
        if (CREATE2_FACTORY.code.length == 0) revert NoCode("CREATE2_FACTORY", CREATE2_FACTORY);
        (bool ok, bytes memory ret) = CREATE2_FACTORY.call(abi.encodePacked(CREATE3_FACTORY_SALT, code));
        if (!ok || ret.length != 20 || address(bytes20(ret)) != f || f.code.length == 0) {
            revert Create3FactoryFailed(f);
        }
    }

    /// @notice Whether `key` is a program key known to belong to a test guest: the tiny test guest, or the
    /// reproducible linux/amd64 TEST build of the aggregation guest. The script refuses these outside Anvil, and
    /// outside Anvil it also refuses any key other than PRODUCTION_PROGRAM_VKEY.
    /// @param key The program key.
    /// @return True for a known test key.
    function isTestProgramKey(bytes32 key) public pure returns (bool) {
        return key == TINY_TEST_PROGRAM_VKEY || key == TEST_AGG_PROGRAM_VKEY;
    }

    /// @notice Revert unless `sp1` is SP1's v6.1.0 Groth16 verifier (its VERIFIER_HASH), or an SP1 gateway whose
    /// route for that verifier's selector is set, not frozen, and leads to a verifier with that hash. Reverts
    /// `Sp1MockVerifierOutsideAnvil` if `sp1` has SP1MockVerifier's code. Used outside Anvil only.
    /// @dev A contract can claim any VERIFIER_HASH, so this catches a mistake (the mock, another circuit version),
    /// not a hostile verifier. The deployer still names the address.
    /// @param sp1 The SP1 verifier address given as SP1_VERIFIER.
    function checkSp1Verifier(address sp1) public view {
        if (sp1.codehash == keccak256(type(SP1MockVerifier).runtimeCode)) revert Sp1MockVerifierOutsideAnvil(sp1);
        bytes32 want = SP1_V610_GROTH16_VERIFIER_HASH;
        if (_verifierHash(sp1) == want) return;
        try ISP1VerifierGateway(sp1).routes(bytes4(want)) returns (address routed, bool frozen) {
            if (!frozen && routed != address(0) && routed.code.length != 0 && _verifierHash(routed) == want) return;
        } catch {}
        revert Sp1VerifierNotV610(sp1);
    }

    /// @dev `a.VERIFIER_HASH()`, or 0 if the call fails.
    function _verifierHash(address a) internal view returns (bytes32) {
        try ISP1VerifierWithHash(a).VERIFIER_HASH() returns (bytes32 h) {
            return h;
        } catch {
            return bytes32(0);
        }
    }

    function _log(Deployment memory d) internal view {
        console2.log("chainId     ", block.chainid);
        console2.log("mWETH       ", d.weth);
        console2.log("mUSDC       ", d.usdc);
        console2.log("bridge      ", d.bridge);
        console2.log("config      ", d.config);
        console2.log("gate        ", d.gate);
        console2.log("codec       ", d.codec);
        console2.log("verifier    ", d.verifier);
        console2.log("council     ", d.council);
        console2.log("operator    ", d.operator);
        if (d.sp1Verifier != address(0)) {
            console2.log("sp1Verifier ", d.sp1Verifier);
            console2.log("programVKey ", vm.toString(d.programVKey));
        }
    }

    function _write(Deployment memory d, string memory path) internal {
        string memory k = "deployment";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeAddress(k, "weth", d.weth);
        vm.serializeAddress(k, "usdc", d.usdc);
        vm.serializeAddress(k, "bridge", d.bridge);
        vm.serializeAddress(k, "config", d.config);
        vm.serializeAddress(k, "gate", d.gate);
        vm.serializeAddress(k, "codec", d.codec);
        vm.serializeBytes32(k, "templateHash", IPromptCodec(d.codec).templateHash());
        vm.serializeAddress(k, "verifier", d.verifier);
        vm.serializeBytes32(k, "verifierRoute", IInferenceVerifier(d.verifier).route());
        vm.serializeAddress(k, "council", d.council);
        if (d.sp1Verifier != address(0)) {
            vm.serializeAddress(k, "sp1Verifier", d.sp1Verifier);
            vm.serializeBytes32(k, "programVKey", d.programVKey);
        }
        string memory json = vm.serializeAddress(k, "operator", d.operator);
        vm.writeJson(json, path);
        console2.log("wrote       ", path);
    }
}
