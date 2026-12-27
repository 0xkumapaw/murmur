import { defineChain, parseAbi, parseEther, type Address, type Chain } from "viem";

export const PORT = Number(process.env.PORT || 4477);
export const ZERO: Address = "0x0000000000000000000000000000000000000000";
export const V4_DYNAMIC_FEE = 0x800000;

// Same address on every supported chain.
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
export const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

export type V2Dex = { id: string; label: string; factory: Address; router: Address };
export type V3Dex = { id: string; label: string; factory: Address; quoter: Address; router: Address; fees: readonly number[] };
export type V4Dex = {
  label: string; poolManager: Address; quoter: Address; universalRouter: Address;
  /**
   * With a StateView, pools are found by checking the standard hookless fee tiers. Without one, the
   * PoolManager's full event history is scanned, which finds every pool but needs an RPC that allows it.
   */
  stateView?: Address;
  /**
   * Finds pools the standard tiers miss (custom fees, hooks, pairs against other tokens): DexScreener lists
   * the pool ids, and each pool's settings are then read on-chain and checked against its id.
   */
  lookup?: { dexScreenerChain: string; positionManager: Address };
};
export type ChainConfig = {
  key: ChainKey;
  chain: Chain;
  defaultRpc: string;
  explorer: string;
  wrapped: Address;
  disperse: Address;
  v2: V2Dex[];
  v3: V3Dex[];
  v4: V4Dex;
  /** Lowest priority fee the network accepts; smaller user values are raised to this. */
  minTipGwei: number;
  /** Native coin kept back for gas when buying with "% of balance". */
  gasReserve: bigint;
  /** OP Stack chains charge an L1 data fee on top of gas; this contract prices it. */
  l1FeeOracle?: Address;
};
export type ChainKey = "elysium" | "bnb" | "ink";

const chain = (id: number, name: string, symbol: string, rpc: string, explorer: string) =>
  defineChain({
    id, name,
    nativeCurrency: { name: symbol, symbol, decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    blockExplorers: { default: { name: `${name} Explorer`, url: explorer } },
    contracts: { multicall3: { address: MULTICALL3 } },
  });

const ELYSIUM_RPC = process.env.RPC_URL || "https://rpc.elysium.kinetiq.xyz";
const BNB_RPC = process.env.BNB_RPC_URL || "https://bsc-dataseed.bnbchain.org";
const INK_RPC = process.env.INK_RPC_URL || "https://rpc-gel.inkonchain.com";

export const CHAINS: Record<ChainKey, ChainConfig> = {
  // Kinetiq's L2 for Hyperliquid. Do NOT use viem/chains "elysiumTestnet" - unrelated chain.
  // Verified on-chain (code present, router.factory()/WETH() match) on 2026-11-30.
  elysium: {
    key: "elysium",
    chain: chain(99901, "Elysium", "HYPE", ELYSIUM_RPC, "https://elysium.kinetiq.xyz"),
    defaultRpc: ELYSIUM_RPC,
    explorer: "https://elysium.kinetiq.xyz",
    wrapped: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81",
    disperse: "0xd15fE25eD0Dba12fE05e7029C88b10C25e8880E3",
    v2: [{ id: "v2", label: "Uniswap v2 · 0.3%", factory: "0xBbBcC62853a5fA27b93d6Bab3E6F7ce841E25Df2", router: "0xE783DE89a7F0408687f051e3E6D0BEb62719EbAd" }],
    v3: [{
      id: "v3", label: "Uniswap v3", fees: [100, 500, 3000, 10000],
      factory: "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f",
      quoter: "0x204FAca1764B154221e35c0d20aBb3c525710498",
      router: "0x2d01411773c8C24805306E89A41F7855C3c4Fe65",
    }],
    v4: {
      label: "Uniswap v4",
      poolManager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1",
      quoter: "0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5",
      universalRouter: "0xA13f7611115752DEB2B13813BDDE16A5073e4b45", // v2.1.2
    },
    minTipGwei: 0,
    gasReserve: parseEther("0.001"),
  },
  // Verified on-chain (code present, factory()/WETH()/poolManager() match) on 2026-12-25.
  bnb: {
    key: "bnb",
    chain: chain(56, "BNB Chain", "BNB", BNB_RPC, "https://bscscan.com"),
    defaultRpc: BNB_RPC,
    explorer: "https://bscscan.com",
    wrapped: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
    disperse: "0xD152f549545093347A162Dce210e7293f1452150",
    v2: [
      { id: "pcs-v2", label: "PancakeSwap v2 · 0.25%", factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73", router: "0x10ED43C718714eb63d5aA57B78B54704E256024E" },
      { id: "uni-v2", label: "Uniswap v2 · 0.3%", factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24" },
    ],
    v3: [
      {
        id: "pcs-v3", label: "PancakeSwap v3", fees: [100, 500, 2500, 10000],
        factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
        quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
        router: "0x13f4EA83D0bd40E75C8222255bc855a974568Dd4", // SmartRouter, SwapRouter02-compatible
      },
      {
        id: "uni-v3", label: "Uniswap v3", fees: [100, 500, 3000, 10000],
        factory: "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7",
        quoter: "0x78D78E420Da98ad378D7799bE8f4AF69033EB077",
        router: "0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2",
      },
    ],
    v4: {
      label: "Uniswap v4",
      poolManager: "0x28e2Ea090877bF75740558f6BFB36A5ffeE9e9dF",
      quoter: "0x9F75dD27D6664c475B90e105573E550ff69437B0",
      universalRouter: "0x1906c1d672b88cD1B9aC7593301cA990F94Eae07",
      stateView: "0xd13Dd3D6E93f276FAfc9Db9E6BB47C1180aeE0c4",
      lookup: { dexScreenerChain: "bsc", positionManager: "0x7A4a5c919aE2541AeD11041A1AEeE68f1287f95b" },
    },
    minTipGwei: 0.05,
    gasReserve: parseEther("0.001"),
  },
  // Verified on-chain (code present, factory()/WETH()/poolManager() match) on 2026-12-25.
  ink: {
    key: "ink",
    chain: chain(57073, "Ink", "ETH", INK_RPC, "https://explorer.inkonchain.com"),
    defaultRpc: INK_RPC,
    explorer: "https://explorer.inkonchain.com",
    wrapped: "0x4200000000000000000000000000000000000006",
    disperse: "0xd15fE25eD0Dba12fE05e7029C88b10C25e8880E3", // same bytecode as on Elysium
    v2: [
      { id: "inky-v2", label: "InkySwap v2 · 0.3%", factory: "0x458C5d5B75ccBA22651D2C5b61cB1EA1e0b0f95D", router: "0xA8C1C38FF57428e5C3a34E0899Be5Cb385476507" },
      { id: "uni-v2", label: "Uniswap v2 · 0.3%", factory: "0xfe57A6BA1951F69aE2Ed4abe23e0f095DF500C04", router: "0xB3FB126ACDd5AdCA2f50Ac644a7a2303745f18b4" },
    ],
    v3: [{
      id: "uni-v3", label: "Uniswap v3", fees: [100, 500, 3000, 10000],
      factory: "0x640887A9ba3A9C53Ed27D0F7e8246A4F933f3424",
      quoter: "0x96b572D2d880cf2Fa2563651BD23ADE6f5516652",
      router: "0x177778F19E89dD1012BdBe603F144088A95C4B53",
    }],
    v4: {
      label: "Uniswap v4",
      poolManager: "0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32",
      quoter: "0x8928074CA1b241D8Ec02815881c1Af11E8bC5219",
      universalRouter: "0x112908daC86e20e7241B0927479Ea3Bf935d1fa0", // v2.0
      stateView: "0x76Fd297e2D437cd7f76d50F01AfE6160f86e9990",
      lookup: { dexScreenerChain: "ink", positionManager: "0x1b35d13a2E2528f192637F14B05f0Dc0e7dEB566" },
    },
    minTipGwei: 0.001,
    gasReserve: parseEther("0.0002"),
    l1FeeOracle: "0x420000000000000000000000000000000000000F",
  },
};

export const erc20Abi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);

export const multicallAbi = parseAbi([
  "function getEthBalance(address addr) view returns (uint256)",
]);

export const l1FeeOracleAbi = parseAbi([
  "function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)",
  "function getOperatorFee(uint256 gasUsed) view returns (uint256)",
]);

export const disperseAbi = parseAbi([
  "function disperseEther(address[] recipients, uint256[] values) payable",
]);

export const v2FactoryAbi = parseAbi([
  "function getPair(address, address) view returns (address)",
]);

export const v2RouterAbi = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])",
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);

export const v3FactoryAbi = parseAbi([
  "function getPool(address, address, uint24) view returns (address)",
]);

export const v3QuoterAbi = parseAbi([
  "struct QuoteParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }",
  "function quoteExactInputSingle(QuoteParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

export const swapRouter02Abi = parseAbi([
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);

export const v4QuoterAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)",
]);

export const stateViewAbi = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
]);

export const positionManagerAbi = parseAbi([
  "function poolKeys(bytes25 poolId) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)",
]);

export const universalRouterAbi = parseAbi([
  "function execute(bytes commands, bytes[] inputs, uint256 deadline) payable",
]);

export const permit2Abi = parseAbi([
  "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);
