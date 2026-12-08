// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig} from "../../src/gate/SekishoConfig.sol";
import {MockRollupBridge} from "../../src/bridge/MockRollupBridge.sol";
import {MockVerifier} from "../../src/verifier/MockVerifier.sol";
import {IInferenceVerifier} from "../../src/verifier/IInferenceVerifier.sol";
import {PromptCodec} from "../../src/gate/PromptCodec.sol";
import {StubCodec} from "../utils/StubCodec.sol";
import {CodecVectors} from "../codec/CodecVectors.sol";
import {ZkVmVerifier} from "../../src/verifier/ZkVmVerifier.sol";
import {SP1MockVerifier} from "sp1-contracts/SP1MockVerifier.sol";
import {SP1Verifier as SP1VerifierGroth16} from "sp1-contracts/v6.1.0/SP1VerifierGroth16.sol";
import {SP1Verifier as SP1VerifierGroth16V600} from "sp1-contracts/v6.0.0/SP1VerifierGroth16.sol";
import {SP1VerifierGateway} from "sp1-contracts/SP1VerifierGateway.sol";
import {Groth16D1Fixture} from "../verifier/Groth16D1Fixture.sol";
import {Create3Factory} from "../../src/deploy/Create3Factory.sol";

/// @notice A verifier that is not the mock, for the outside-Anvil path.
contract NonMockVerifier is IInferenceVerifier {
    function verify(bytes32, bytes calldata) external pure returns (bool) {
        return false;
    }

    function route() external pure returns (bytes32) {
        return "sp1-groth16";
    }
}

contract DeployScriptTest is Test {
    Deploy internal script;
    address internal council = makeAddr("council");
    address internal operator = makeAddr("operator");

    function setUp() public {
        script = new Deploy();
    }

    function _params() internal view returns (Deploy.Params memory p) {
        p = Deploy.Params({
            deployer: address(script),
            council: council,
            operator: operator,
            codec: address(0),
            verifier: address(0),
            modelId: bytes32(0),
            configHash: bytes32(0),
            lock: 7 days,
            grace: 1 hours,
            configDelay: 7 days,
            fastCapBps: 500
        });
    }

    function test_deploysOnAnvilWithMocks() public {
        Deploy.Deployment memory d = script.deploy(_params());
        SekishoGate gate = SekishoGate(d.gate);
        assertEq(address(gate.bridge()), d.bridge);
        assertEq(MockRollupBridge(d.bridge).gate(), d.gate);
        assertEq(MockRollupBridge(d.bridge).operator(), operator);
        assertEq(MockRollupBridge(d.bridge).tokenAt(0), d.weth);
        assertEq(MockRollupBridge(d.bridge).tokenAt(1), d.usdc);
        assertEq(gate.council(), council);
        assertEq(gate.LOCK(), 7 days);
        assertEq(gate.GRACE(), 1 hours);
        assertEq(gate.FAST_CAP_BPS(), 500);
        SekishoConfig config = SekishoConfig(d.config);
        assertEq(address(config.epoch(0).codec), d.codec);
        assertEq(address(config.epoch(0).verifier), d.verifier);
        assertEq(config.epoch(0).policy, 1);
        assertEq(IInferenceVerifier(d.verifier).route(), bytes32("mock"));
        // The default codec is the real PromptCodec, and epoch 0 pins its template hash.
        assertEq(d.codec.codehash, address(new PromptCodec()).codehash, "default codec is PromptCodec");
        assertEq(config.epoch(0).templateHash, PromptCodec(d.codec).templateHash());
        assertEq(config.epoch(0).templateHash, CodecVectors.TEMPLATE_HASH);
    }

    function test_injectedCodecIsUsed() public {
        StubCodec c = new StubCodec(keccak256("real template stand-in"));
        Deploy.Params memory p = _params();
        p.codec = address(c);
        Deploy.Deployment memory d = script.deploy(p);
        assertEq(d.codec, address(c));
        assertEq(SekishoConfig(d.config).epoch(0).templateHash, keccak256("real template stand-in"));
    }

    function test_refusesEmptyCouncil() public {
        Deploy.Params memory p = _params();
        p.council = address(0);
        vm.expectRevert(Deploy.EmptyCouncil.selector);
        script.deploy(p);
    }

    function test_refusesZeroOperatorAndParameters() public {
        Deploy.Params memory p = _params();
        p.operator = address(0);
        vm.expectRevert(Deploy.ZeroOperator.selector);
        script.deploy(p);
        p = _params();
        p.lock = 0;
        vm.expectRevert(abi.encodeWithSelector(Deploy.ZeroParameter.selector, "LOCK"));
        script.deploy(p);
        p = _params();
        p.grace = 0;
        vm.expectRevert(abi.encodeWithSelector(Deploy.ZeroParameter.selector, "GRACE"));
        script.deploy(p);
        p = _params();
        p.configDelay = 0;
        vm.expectRevert(abi.encodeWithSelector(Deploy.ZeroParameter.selector, "CONFIG_DELAY"));
        script.deploy(p);
        p = _params();
        p.fastCapBps = 0;
        vm.expectRevert(abi.encodeWithSelector(Deploy.ZeroParameter.selector, "FAST_CAP_BPS"));
        script.deploy(p);
    }

    /// @dev LOCK <= GRACE would let a slow-path lock expire in the block it is set (see SekishoGate).
    function test_refusesLockNotAboveGrace() public {
        Deploy.Params memory p = _params();
        p.lock = 1 hours;
        p.grace = 2 hours;
        vm.expectRevert(abi.encodeWithSelector(Deploy.LockNotAboveGrace.selector, uint64(1 hours), uint64(2 hours)));
        script.deploy(p);
        p.lock = 2 hours;
        vm.expectRevert(abi.encodeWithSelector(Deploy.LockNotAboveGrace.selector, uint64(2 hours), uint64(2 hours)));
        script.deploy(p);
        // A short-window demo deployment with LOCK above GRACE is fine.
        p.lock = 2 hours + 1;
        Deploy.Deployment memory d = script.deploy(p);
        assertEq(SekishoGate(d.gate).LOCK(), 2 hours + 1);
    }

    function test_rangeHelpersRefuseValuesThatWouldWrap() public {
        assertEq(script.toUint64("LOCK_SECONDS", type(uint64).max), type(uint64).max);
        assertEq(script.toUint16("FAST_CAP_BPS", type(uint16).max), type(uint16).max);
        uint256 wrapsToOneHour = (uint256(1) << 64) + 3600;
        vm.expectRevert(abi.encodeWithSelector(Deploy.ParameterOutOfRange.selector, "LOCK_SECONDS", wrapsToOneHour));
        script.toUint64("LOCK_SECONDS", wrapsToOneHour);
        vm.expectRevert(abi.encodeWithSelector(Deploy.ParameterOutOfRange.selector, "FAST_CAP_BPS", uint256(66036)));
        script.toUint16("FAST_CAP_BPS", 66036); // 66036 mod 65536 = 500
    }

    /// @dev The environment path: a value that does not fit its type is refused, not wrapped. No other test reads
    /// these variables, so setting them here does not leak into another test.
    function test_readParamsRefusesOutOfRangeEnvironment() public {
        vm.setEnv("LOCK_SECONDS", "604800");
        vm.setEnv("GRACE_SECONDS", "3600");
        vm.setEnv("CONFIG_DELAY_SECONDS", "604800");
        vm.setEnv("FAST_CAP_BPS", "500");
        Deploy.Params memory p = script.readParams(address(this));
        assertEq(p.lock, 7 days);
        assertEq(p.grace, 1 hours);
        assertEq(p.configDelay, 7 days);
        assertEq(p.fastCapBps, 500);

        _expectOutOfRange("LOCK_SECONDS", "18446744073709555216", (uint256(1) << 64) + 3600, "604800");
        _expectOutOfRange("GRACE_SECONDS", "18446744073709555216", (uint256(1) << 64) + 3600, "3600");
        _expectOutOfRange("CONFIG_DELAY_SECONDS", "18446744073709555216", (uint256(1) << 64) + 3600, "604800");
        _expectOutOfRange("FAST_CAP_BPS", "66036", 66036, "500");
    }

    function _expectOutOfRange(string memory name, string memory bad, uint256 badValue, string memory good) internal {
        vm.setEnv(name, bad);
        vm.expectRevert(abi.encodeWithSelector(Deploy.ParameterOutOfRange.selector, name, badValue));
        script.readParams(address(this));
        vm.setEnv(name, good);
    }

    function test_refusesMockVerifierOutsideAnvil() public {
        MockVerifier mock = new MockVerifier(); // deployed while still on Anvil
        StubCodec c = new StubCodec(keccak256("t"));
        vm.chainId(11155111);
        Deploy.Params memory p = _params();
        p.codec = address(c);
        p.modelId = keccak256("m");
        p.configHash = keccak256("c");
        // No verifier given: the script would deploy the mock.
        vm.expectRevert(abi.encodeWithSelector(Deploy.MockVerifierOutsideAnvil.selector, uint256(11155111)));
        script.deploy(p);
        // An existing mock given explicitly.
        p.verifier = address(mock);
        vm.expectRevert(abi.encodeWithSelector(Deploy.MockVerifierOutsideAnvil.selector, uint256(11155111)));
        script.deploy(p);
    }

    function test_refusesPlaceholdersOutsideAnvil() public {
        NonMockVerifier v = new NonMockVerifier();
        vm.chainId(11155111);
        Deploy.Params memory p = _params();
        p.verifier = address(v);
        vm.expectRevert(abi.encodeWithSelector(Deploy.PlaceholderOutsideAnvil.selector, "MODEL_ID"));
        script.deploy(p);
        p.modelId = keccak256("m");
        vm.expectRevert(abi.encodeWithSelector(Deploy.PlaceholderOutsideAnvil.selector, "CONFIG_HASH"));
        script.deploy(p);
        // With a real-looking verifier and pins, it deploys, with the real PromptCodec.
        p.configHash = keccak256("c");
        Deploy.Deployment memory d = script.deploy(p);
        assertEq(SekishoGate(d.gate).council(), council);
        assertEq(SekishoConfig(d.config).epoch(0).templateHash, CodecVectors.TEMPLATE_HASH);
    }

    /// @dev The MockVerifier itself also refuses to exist outside Anvil.
    function test_mockVerifierConstructorRefusesOutsideAnvil() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(MockVerifier.NotAnvil.selector, uint256(1)));
        new MockVerifier();
    }

    // ---------------------------------------------------------------- VERIFIER=zkvm

    bytes32 internal constant VKEY = keccak256("test.program.vkey");

    function _zk(address sp1Verifier) internal pure returns (Deploy.ZkVmParams memory) {
        return Deploy.ZkVmParams({enabled: true, sp1Verifier: sp1Verifier, programVKey: VKEY});
    }

    /// @dev The zkvm parameters a deployment outside Anvil needs: the production guest's key.
    function _zkProd(address sp1Verifier) internal view returns (Deploy.ZkVmParams memory z) {
        z = _zk(sp1Verifier);
        z.programVKey = script.PRODUCTION_PROGRAM_VKEY();
    }

    /// @dev With no SP1_VERIFIER the script deploys SP1's v6.1.0 Groth16 verifier after the gate, so the gate
    /// gets the same address as on the MockVerifier path.
    function test_zkvmDeploysSp1VerifierAfterGateAndKeepsGateAddress() public {
        uint256 snap = vm.snapshotState();
        address mockPathGate = script.deploy(_params()).gate;
        vm.revertToState(snap);

        Deploy.Deployment memory d = script.deploy(_params(), _zk(address(0)));
        assertEq(d.gate, mockPathGate, "same gate address as the mock path");
        assertEq(d.programVKey, VKEY);
        assertEq(d.sp1Verifier, vm.computeCreateAddress(address(script), vm.getNonce(address(script)) - 1));
        assertEq(d.sp1Verifier.codehash, address(new SP1VerifierGroth16()).codehash, "SP1 v6.1.0 Groth16 verifier");
        assertEq(SP1VerifierGroth16(d.sp1Verifier).VERSION(), "v6.1.0");
        ZkVmVerifier v = ZkVmVerifier(d.verifier);
        assertEq(address(v.SP1_VERIFIER()), d.sp1Verifier);
        assertEq(v.PROGRAM_VKEY(), VKEY);
        assertEq(IInferenceVerifier(d.verifier).route(), bytes32("sp1-groth16"));
        assertEq(address(SekishoConfig(d.config).epoch(0).verifier), d.verifier);
        assertEq(SekishoGate(d.gate).council(), council);
    }

    function test_zkvmUsesGivenSp1Verifier() public {
        SP1MockVerifier given = new SP1MockVerifier();
        uint256 nonceBefore = vm.getNonce(address(script));
        Deploy.Deployment memory d = script.deploy(_params(), _zk(address(given)));
        assertEq(vm.getNonce(address(script)), nonceBefore + 7, "no extra create");
        assertEq(d.sp1Verifier, address(given));
        assertEq(address(ZkVmVerifier(d.verifier).SP1_VERIFIER()), address(given));
        // SP1's mock accepts an empty proof: the wiring reaches it.
        assertTrue(IInferenceVerifier(d.verifier).verify(keccak256("any"), ""));
    }

    function test_zkvmRefusesBadParameters() public {
        Deploy.ZkVmParams memory z = _zk(address(0));
        z.programVKey = bytes32(0);
        vm.expectRevert(Deploy.MissingProgramVKey.selector);
        script.deploy(_params(), z);

        address empty = makeAddr("no code");
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCode.selector, "SP1_VERIFIER", empty));
        script.deploy(_params(), _zk(empty));

        Deploy.Params memory p = _params();
        p.verifier = address(new NonMockVerifier());
        vm.expectRevert(abi.encodeWithSelector(Deploy.ZkVmWithVerifierAddress.selector, p.verifier));
        script.deploy(p, _zk(address(0)));
    }

    /// @dev Outside Anvil the zkvm path is allowed (it deploys no mock); the placeholder rules still apply.
    function test_zkvmOutsideAnvil() public {
        vm.chainId(11155111);
        Deploy.Params memory p = _params();
        vm.expectRevert(abi.encodeWithSelector(Deploy.PlaceholderOutsideAnvil.selector, "MODEL_ID"));
        script.deploy(p, _zk(address(0)));
        p.modelId = keccak256("m");
        p.configHash = keccak256("c");
        Deploy.Deployment memory d = script.deploy(p, _zkProd(address(0)));
        assertEq(IInferenceVerifier(d.verifier).route(), bytes32("sp1-groth16"));
        assertEq(d.programVKey, script.PRODUCTION_PROGRAM_VKEY());
        // Without zkvm and without a verifier the script still refuses to deploy the mock.
        vm.expectRevert(abi.encodeWithSelector(Deploy.MockVerifierOutsideAnvil.selector, uint256(11155111)));
        script.deploy(p);
    }

    function _sepoliaParams() internal returns (Deploy.Params memory p) {
        vm.chainId(11155111);
        p = _params();
        p.modelId = keccak256("m");
        p.configHash = keccak256("c");
    }

    /// @dev The script's copy of the v6.1.0 hash and test key match their sources.
    function test_pinnedHashAndTestKeyMatchTheirSources() public {
        assertEq(script.SP1_V610_GROTH16_VERIFIER_HASH(), new SP1VerifierGroth16().VERIFIER_HASH());
        assertEq(script.TINY_TEST_PROGRAM_VKEY(), Groth16D1Fixture.VKEY);
        assertTrue(script.isTestProgramKey(Groth16D1Fixture.VKEY));
        assertTrue(script.isTestProgramKey(script.TEST_AGG_PROGRAM_VKEY()));
        assertFalse(script.isTestProgramKey(VKEY));
        assertFalse(script.isTestProgramKey(script.PRODUCTION_PROGRAM_VKEY()));
    }

    /// @dev Negative control: outside Anvil, any key but the production guest's is refused (here an arbitrary key
    /// and the TEST build of the aggregation guest), with SP1's verifier given or deployed. On Anvil any non-zero
    /// key stays usable.
    function test_zkvmRefusesKeysOtherThanProductionOutsideAnvil() public {
        SP1VerifierGroth16 v610 = new SP1VerifierGroth16();
        Deploy.Params memory p = _sepoliaParams();
        vm.expectRevert(abi.encodeWithSelector(Deploy.UnknownProgramKeyOutsideAnvil.selector, VKEY));
        script.deploy(p, _zk(address(0)));
        vm.expectRevert(abi.encodeWithSelector(Deploy.UnknownProgramKeyOutsideAnvil.selector, VKEY));
        script.deploy(p, _zk(address(v610)));
        Deploy.ZkVmParams memory z = _zk(address(v610));
        z.programVKey = script.TEST_AGG_PROGRAM_VKEY();
        vm.expectRevert(abi.encodeWithSelector(Deploy.TestProgramKeyOutsideAnvil.selector, z.programVKey));
        script.deploy(p, z);
        assertEq(script.deploy(p, _zkProd(address(v610))).programVKey, script.PRODUCTION_PROGRAM_VKEY());
        vm.chainId(31337);
        assertEq(script.deploy(p, _zk(address(v610))).programVKey, VKEY);
    }

    /// @dev Negative control: outside Anvil, SP1's own SP1MockVerifier (accepts an empty proof for any claim) is
    /// refused as SP1_VERIFIER. On Anvil it stays allowed (test_zkvmUsesGivenSp1Verifier).
    function test_zkvmRefusesSp1MockVerifierOutsideAnvil() public {
        SP1MockVerifier sp1mock = new SP1MockVerifier();
        Deploy.Params memory p = _sepoliaParams();
        vm.expectRevert(abi.encodeWithSelector(Deploy.Sp1MockVerifierOutsideAnvil.selector, address(sp1mock)));
        script.deploy(p, _zk(address(sp1mock)));
    }

    /// @dev Negative control: outside Anvil, a real SP1 verifier for another circuit version, or any contract
    /// without the v6.1.0 VERIFIER_HASH, is refused. The v6.1.0 verifier itself is accepted.
    function test_zkvmRefusesAnotherSp1CircuitOutsideAnvil() public {
        SP1VerifierGroth16V600 v600 = new SP1VerifierGroth16V600();
        NonMockVerifier other = new NonMockVerifier();
        SP1VerifierGroth16 v610 = new SP1VerifierGroth16();
        Deploy.Params memory p = _sepoliaParams();
        vm.expectRevert(abi.encodeWithSelector(Deploy.Sp1VerifierNotV610.selector, address(v600)));
        script.deploy(p, _zk(address(v600)));
        vm.expectRevert(abi.encodeWithSelector(Deploy.Sp1VerifierNotV610.selector, address(other)));
        script.deploy(p, _zk(address(other)));
        Deploy.Deployment memory d = script.deploy(p, _zkProd(address(v610)));
        assertEq(d.sp1Verifier, address(v610));
    }

    /// @dev A gateway passes outside Anvil only with an unfrozen route to the v6.1.0 verifier.
    function test_zkvmGatewayOutsideAnvilNeedsAnOpenV610Route() public {
        SP1VerifierGateway gw = new SP1VerifierGateway(address(this));
        SP1VerifierGroth16 v610 = new SP1VerifierGroth16();
        Deploy.Params memory p = _sepoliaParams();
        vm.expectRevert(abi.encodeWithSelector(Deploy.Sp1VerifierNotV610.selector, address(gw)));
        script.deploy(p, _zk(address(gw)));
        gw.addRoute(address(new SP1VerifierGroth16V600()));
        vm.expectRevert(abi.encodeWithSelector(Deploy.Sp1VerifierNotV610.selector, address(gw)));
        script.deploy(p, _zk(address(gw)));
        gw.addRoute(address(v610));
        assertEq(script.deploy(p, _zkProd(address(gw))).sp1Verifier, address(gw));
        gw.freezeRoute(bytes4(v610.VERIFIER_HASH()));
        vm.expectRevert(abi.encodeWithSelector(Deploy.Sp1VerifierNotV610.selector, address(gw)));
        script.deploy(p, _zk(address(gw)));
    }

    /// @dev Negative control: outside Anvil, the tiny test guest's key (it commits any digest it is given) is
    /// refused, with SP1's verifier given or deployed by the script.
    function test_zkvmRefusesTestProgramKeyOutsideAnvil() public {
        SP1VerifierGroth16 v610 = new SP1VerifierGroth16();
        Deploy.Params memory p = _sepoliaParams();
        Deploy.ZkVmParams memory z = _zk(address(0));
        z.programVKey = Groth16D1Fixture.VKEY;
        vm.expectRevert(abi.encodeWithSelector(Deploy.TestProgramKeyOutsideAnvil.selector, Groth16D1Fixture.VKEY));
        script.deploy(p, z);
        z.sp1Verifier = address(v610);
        vm.expectRevert(abi.encodeWithSelector(Deploy.TestProgramKeyOutsideAnvil.selector, Groth16D1Fixture.VKEY));
        script.deploy(p, z);
        // On Anvil the test key stays usable (scripts/devnet.sh with the test guest of S1-results).
        vm.chainId(31337);
        assertEq(script.deploy(p, z).programVKey, Groth16D1Fixture.VKEY);
    }

    function test_parseVerifier() public {
        assertEq(script.parseVerifier(""), address(0));
        assertEq(script.parseVerifier("zkvm"), address(0));
        assertTrue(script.isZkVm("zkvm"));
        assertFalse(script.isZkVm("ZKVM"));
        assertFalse(script.isZkVm(""));
        assertEq(script.parseVerifier("0x00000000000000000000000000000000000000AA"), address(0xAA));
        vm.expectRevert();
        script.parseVerifier("mock");
    }

    /// @dev Only readZkVmParams and readParams read VERIFIER and SP1_PROGRAM_VKEY, and both treat "" and "zkvm" as
    /// "no verifier address", so setting them here cannot change another test's result.
    function test_readZkVmParamsFromEnvironment() public {
        vm.setEnv("VERIFIER", "");
        assertFalse(script.readZkVmParams().enabled);
        vm.setEnv("VERIFIER", "zkvm");
        vm.setEnv("SP1_PROGRAM_VKEY", vm.toString(VKEY));
        Deploy.ZkVmParams memory z = script.readZkVmParams();
        assertTrue(z.enabled);
        assertEq(z.programVKey, VKEY);
        assertEq(z.sp1Verifier, address(0));
        assertEq(script.readParams(address(this)).verifier, address(0));
        vm.setEnv("VERIFIER", "");
    }

    // ---------------------------------------------------------------- CREATE3_LABEL

    function _c3(string memory label) internal pure returns (Deploy.Create3Params memory) {
        return Deploy.Create3Params({enabled: true, label: label});
    }

    /// @dev Every contract lands where `create3Address` says, and the stack is wired as on the nonce path.
    function test_create3DeploysAtComputedAddresses() public {
        Deploy.Deployment memory d = script.deploy(_params(), _zk(address(0)), _c3("t"));
        address me = address(script);
        assertEq(d.weth, script.create3Address(me, "t", "weth"));
        assertEq(d.usdc, script.create3Address(me, "t", "usdc"));
        assertEq(d.codec, script.create3Address(me, "t", "codec"));
        assertEq(d.sp1Verifier, script.create3Address(me, "t", "sp1-verifier"));
        assertEq(d.verifier, script.create3Address(me, "t", "verifier"));
        assertEq(d.config, script.create3Address(me, "t", "config"));
        assertEq(d.bridge, script.create3Address(me, "t", "bridge"));
        assertEq(d.gate, script.create3Address(me, "t", "gate"));
        assertEq(address(SekishoGate(d.gate).bridge()), d.bridge);
        assertEq(MockRollupBridge(d.bridge).gate(), d.gate);
        assertEq(MockRollupBridge(d.bridge).operator(), operator);
        assertEq(MockRollupBridge(d.bridge).tokenAt(0), d.weth);
        assertEq(MockRollupBridge(d.bridge).tokenAt(1), d.usdc);
        assertEq(SekishoGate(d.gate).council(), council);
        assertEq(SekishoGate(d.gate).LOCK(), 7 days);
        assertEq(d.codec.codehash, address(new PromptCodec()).codehash, "real PromptCodec");
        SekishoConfig config = SekishoConfig(d.config);
        assertEq(config.epoch(0).templateHash, CodecVectors.TEMPLATE_HASH);
        assertEq(address(config.epoch(0).verifier), d.verifier);
        assertEq(address(ZkVmVerifier(d.verifier).SP1_VERIFIER()), d.sp1Verifier);
        assertEq(SP1VerifierGroth16(d.sp1Verifier).VERSION(), "v6.1.0");
        assertEq(ZkVmVerifier(d.verifier).PROGRAM_VKEY(), VKEY);
    }

    /// @dev The gate's address depends on the deployer and the label only: not on the deployer's nonce, the
    /// verifier, the council or the timers. That is what lets the proofs be made before the deployment.
    function test_create3GateAddressIgnoresNonceAndParameters() public {
        address want = script.create3Address(address(script), "t", "gate");
        uint256 snap = vm.snapshotState();
        assertEq(script.deploy(_params(), _zk(address(0)), _c3("t")).gate, want);
        vm.revertToState(snap);
        vm.setNonce(address(script), 99);
        Deploy.Params memory p = _params();
        p.council = makeAddr("another council");
        p.lock = 2 days;
        p.fastCapBps = 100;
        assertEq(script.deploy(p, Deploy.ZkVmParams(false, address(0), bytes32(0)), _c3("t")).gate, want);
    }

    /// @dev Negative controls: another label or another deployer gives another gate, so a deployment cannot land
    /// on the address of the proofs by accident.
    function test_create3AddressDependsOnLabelAndDeployer() public {
        address a = script.create3Address(address(script), "t", "gate");
        assertTrue(a != script.create3Address(address(script), "u", "gate"), "label");
        assertTrue(a != script.create3Address(makeAddr("other"), "t", "gate"), "deployer");
        assertTrue(a != script.create3Address(address(script), "t", "bridge"), "name");
    }

    /// @dev A label is used once: a second deployment under it reverts and changes nothing.
    function test_create3LabelUsedOnce() public {
        script.deploy(_params(), _zk(address(0)), _c3("t"));
        vm.expectRevert(abi.encodeWithSelector(Create3Factory.ProxyFailed.selector, script.create3Salt("t", "weth")));
        script.deploy(_params(), _zk(address(0)), _c3("t"));
        // Another label deploys a second, independent stack.
        Deploy.Deployment memory d = script.deploy(_params(), _zk(address(0)), _c3("u"));
        assertEq(d.gate, script.create3Address(address(script), "u", "gate"));
    }

    /// @dev The refusals of the nonce path apply on the CREATE3 path too, before anything is created.
    function test_create3KeepsTheChecks() public {
        Deploy.Params memory p = _sepoliaParams();
        vm.expectRevert(abi.encodeWithSelector(Deploy.MockVerifierOutsideAnvil.selector, uint256(11155111)));
        script.deploy(p, Deploy.ZkVmParams(false, address(0), bytes32(0)), _c3("t"));
        vm.expectRevert(abi.encodeWithSelector(Deploy.UnknownProgramKeyOutsideAnvil.selector, VKEY));
        script.deploy(p, _zk(address(0)), _c3("t"));
        Deploy.ZkVmParams memory prod = _zkProd(address(0));
        p.council = address(0);
        vm.expectRevert(Deploy.EmptyCouncil.selector);
        script.deploy(p, prod, _c3("t"));
        // With the production key and pins it deploys, and the gate is where it was computed.
        p.council = council;
        Deploy.Deployment memory d = script.deploy(p, prod, _c3("t"));
        assertEq(d.gate, script.create3Address(address(script), "t", "gate"));
        assertEq(d.programVKey, script.PRODUCTION_PROGRAM_VKEY());
    }

    function test_create3RefusesEmptyLabel() public {
        vm.expectRevert(Deploy.EmptyCreate3Label.selector);
        script.deploy(_params(), _zk(address(0)), Deploy.Create3Params({enabled: true, label: ""}));
    }

    function test_readCreate3ParamsFromEnvironment() public {
        vm.setEnv("CREATE3_LABEL", "");
        assertFalse(script.readCreate3Params().enabled);
        vm.setEnv("CREATE3_LABEL", "sepolia-D1-v1");
        Deploy.Create3Params memory c = script.readCreate3Params();
        assertTrue(c.enabled);
        assertEq(c.label, "sepolia-D1-v1");
        vm.setEnv("CREATE3_LABEL", "");
    }
}
