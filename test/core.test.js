import { describe, it, expect } from "vitest";
import { ethers } from "ethers";
import {
  SEL_INIT_POOL,
  SEL_ADD_OWNERS,
  SEL_SET_STARTED,
  matchedMethod,
  computePoolId,
  parseCLInitializeEvent,
  parseHookPoolStartedEvent,
  filterAlphaInitializeLogs,
  CL_INITIALIZE_TOPIC,
  CL_POOL_MANAGER_ABI,
  HOOK_EVENT_ABI,
  isValidPoolId,
  isTxHash,
  pancakePoolUrl,
  bscscanTxUrl,
  bscscanTokenUrl,
  feeToPercent,
  priceFromSqrtX96,
  inversePriceFromSqrtX96,
  formatPrices,
  formatPrice,
  orientPool,
  quoteRank,
  shortPoolId,
  formatUiTime,
  humanizeNumberString,
  buildPoolKeyboard,
  findFirstNonceIncrease,
  parseRpcUrls,
  maskRpcUrl,
  maskUrlsInText,
  iface
} from "../src/core.js";

describe("selectors", () => {
  it("initializePool selector matches the known method id", () => {
    expect(SEL_INIT_POOL).toBe("0x57c036db");
  });
  it("addPoolOwners selector is derived from addPoolOwners(bytes32,address[])", () => {
    expect(iface.getFunction("addPoolOwners").format("sighash")).toBe(
      "addPoolOwners(bytes32,address[])"
    );
    expect(SEL_ADD_OWNERS).toBe("0xfe7815ed");
  });
  it("setPoolStartedTimestamp selector is derived from setPoolStartedTimestamp(bytes32,uint256)", () => {
    expect(iface.getFunction("setPoolStartedTimestamp").format("sighash")).toBe(
      "setPoolStartedTimestamp(bytes32,uint256)"
    );
    expect(SEL_SET_STARTED).toBe("0x70e2af29");
  });
});

describe("matchedMethod", () => {
  it("detects all three methods and rejects others", () => {
    expect(matchedMethod(SEL_INIT_POOL + "00")).toBe("initializePool");
    expect(matchedMethod(SEL_ADD_OWNERS + "00")).toBe("addPoolOwners");
    expect(matchedMethod(SEL_SET_STARTED + "00")).toBe("setPoolStartedTimestamp");
    expect(matchedMethod("0xdeadbeef")).toBe(null);
    expect(matchedMethod("")).toBe(null);
  });
});

describe("computePoolId", () => {
  it("returns a 32-byte keccak hash for valid PoolKey fields", () => {
    const pid = computePoolId(
      "0x365DE036A1F7dcCb621530d517133521debB2013",
      "0x55d398326f99059fF775485246999027B3197955",
      "0xb0bb171D333569CfD28a37F5c5DdDAAa90aD46af",
      "0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b",
      67,
      "0x" + "00".repeat(32)
    );
    expect(pid).toMatch(/^0x[0-9a-f]{64}$/);
  });
  it("is deterministic", () => {
    const args = [
      "0x365DE036A1F7dcCb621530d517133521debB2013",
      "0x55d398326f99059fF775485246999027B3197955",
      "0xb0bb171D333569CfD28a37F5c5DdDAAa90aD46af",
      "0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b",
      67,
      "0x" + "00".repeat(32)
    ];
    expect(computePoolId(...args)).toBe(computePoolId(...args));
  });
  it("returns null on bad input", () => {
    expect(computePoolId("not-an-address", "x", "y", "z", 0, "0x")).toBe(null);
  });
});

describe("decode addPoolOwners", () => {
  it("round-trips poolId and owners", () => {
    const poolId = "0xae74941d0ff92e1e6c26a11fa0762ef29b87786e60daf62be00477288ec41abd";
    const owners = ["0xB62Abc6D40DDF8127a319c8B987a0017aAe18756"];
    const data = iface.encodeFunctionData("addPoolOwners", [poolId, owners]);
    expect(data.toLowerCase().startsWith(SEL_ADD_OWNERS)).toBe(true);
    const parsed = iface.parseTransaction({ data, value: 0 });
    expect(String(parsed.args.poolId).toLowerCase()).toBe(poolId);
    expect(parsed.args.owners[0].toLowerCase()).toBe(owners[0].toLowerCase());
  });
});

describe("parseCLInitializeEvent", () => {
  const mgrIface = new ethers.Interface(CL_POOL_MANAGER_ABI);
  const poolManager = "0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b";
  const poolId = "0xae74941d0ff92e1e6c26a11fa0762ef29b87786e60daf62be00477288ec41abd";
  const currency0 = "0x365DE036A1F7dcCb621530d517133521debB2013";
  const currency1 = "0x55d398326f99059fF775485246999027B3197955";
  const hooks = "0xb0bb171D333569CfD28a37F5c5DdDAAa90aD46af";
  const encoded = mgrIface.encodeEventLog("Initialize", [
    poolId,
    currency0,
    currency1,
    hooks,
    67,
    "0x" + "00".repeat(32),
    "97034285709124592626698884",
    -134108
  ]);
  const log = { address: poolManager, topics: encoded.topics, data: encoded.data };

  it("extracts the real poolId / fee from the event (not the Hook input)", () => {
    const r = parseCLInitializeEvent([log], poolManager);
    expect(r.poolId).toBe(poolId.toLowerCase());
    expect(r.fee).toBe(67n);
    expect(r.currency0.toLowerCase()).toBe(currency0.toLowerCase());
    expect(r.currency1.toLowerCase()).toBe(currency1.toLowerCase());
    expect(r.sqrtPriceX96).toBe(97034285709124592626698884n);
  });
  it("falls back to scanning all logs when poolManager address differs", () => {
    const r = parseCLInitializeEvent([log], "0x0000000000000000000000000000000000000001");
    expect(r.poolId).toBe(poolId.toLowerCase());
  });
  it("returns null when there is no Initialize log", () => {
    expect(parseCLInitializeEvent([], poolManager)).toBe(null);
    expect(parseCLInitializeEvent(null, poolManager)).toBe(null);
  });
});

describe("filterAlphaInitializeLogs", () => {
  // 真实链上日志：0xA984… 经 CLPositionManager 建池（不走 Hook.initializePool）
  const mgrIface = new ethers.Interface(CL_POOL_MANAGER_ABI);
  const poolManager = "0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b";
  const poolId = "0x0ed93383c381227876010a8b163e54baba7d5726636b04dd9201806f299f0862";
  const alphaHook = "0xb0BAa371b899950B4Ef6A27c21bAf5ef7c434d0f";
  const mk = (hooks, blockNumber, logIndex) => {
    const enc = mgrIface.encodeEventLog("Initialize", [
      poolId,
      "0x0A092E544DA31150b439a1aAA1A3a2214a867F46",
      "0x55d398326f99059fF775485246999027B3197955",
      hooks,
      67,
      "0x00000000000000000000000000000000000000000000000000000000000a0045",
      "26277008790225401207434088831",
      -22074
    ]);
    return {
      address: poolManager,
      topics: enc.topics,
      data: enc.data,
      transactionHash: "0x" + "ab".repeat(32),
      blockNumber,
      logIndex
    };
  };
  const hooks = new Set([alphaHook.toLowerCase()]);

  it("topic0 matches the on-chain Initialize event", () => {
    expect(CL_INITIALIZE_TOPIC).toBe(
      "0x426cc62fe6a33a40ba2788c2c87a9c34ee4582b95bc9fa5a7bb7ae70b750b99c"
    );
  });
  it("keeps pools whose hooks is an Alpha hook", () => {
    const [r] = filterAlphaInitializeLogs([mk(alphaHook, 10, 174)], hooks);
    expect(r.poolId).toBe(poolId);
    expect(r.fee).toBe(67n);
    expect(r.tick).toBe(-22074n);
    expect(r.blockNumber).toBe(10);
    expect(r.poolManager.toLowerCase()).toBe(poolManager);
  });
  it("drops pools with other hooks and sorts by block/logIndex", () => {
    const other = "0x0000000000000000000000000000000000000001";
    const r = filterAlphaInitializeLogs(
      [mk(alphaHook, 12, 1), mk(other, 11, 1), mk(alphaHook, 11, 5)],
      hooks
    );
    expect(r.map((x) => [x.blockNumber, x.logIndex])).toEqual([
      [11, 5],
      [12, 1]
    ]);
    expect(filterAlphaInitializeLogs(null, hooks)).toEqual([]);
  });
});

describe("parseHookPoolStartedEvent", () => {
  const hookIface = new ethers.Interface(HOOK_EVENT_ABI);
  const hook = "0xb0bb171D333569CfD28a37F5c5DdDAAa90aD46af";
  const poolId = "0xae74941d0ff92e1e6c26a11fa0762ef29b87786e60daf62be00477288ec41abd";
  const operator = "0xb55eDCBEc988931a1f25f541B1C09F7AB817CD9E";

  it("topic0 matches the on-chain PoolStartedAtUpdated event", () => {
    expect(hookIface.getEvent("PoolStartedAtUpdated").topicHash.toLowerCase()).toBe(
      "0xcaccc4bc886d75b13de806bf4292e4cc78a042eae40849e6a96242f7d03cb5fb"
    );
  });
  it("extracts poolId and accurate startedTimestamp", () => {
    const enc = hookIface.encodeEventLog("PoolStartedAtUpdated", [poolId, 1779285600, operator]);
    const log = { address: hook, topics: enc.topics, data: enc.data };
    const r = parseHookPoolStartedEvent([log], hook);
    expect(r.poolId).toBe(poolId.toLowerCase());
    expect(r.startedTimestamp).toBe(1779285600n);
    expect(r.operator.toLowerCase()).toBe(operator.toLowerCase());
  });
});

describe("url helpers", () => {
  const pid = "0xae74941d0ff92e1e6c26a11fa0762ef29b87786e60daf62be00477288ec41abd";
  it("validates poolId", () => {
    expect(isValidPoolId(pid)).toBe(true);
    expect(isValidPoolId("0x123")).toBe(false);
  });
  it("builds pancake url only for valid poolId", () => {
    expect(pancakePoolUrl(pid)).toBe(`https://pancakeswap.finance/liquidity/pool/bsc/${pid}`);
    expect(pancakePoolUrl("0x123")).toBe(null);
  });
  it("rejects zero / malformed tx hashes", () => {
    expect(isTxHash("0x" + "0".repeat(64))).toBe(false);
    expect(isTxHash("0x" + "a".repeat(64))).toBe(true);
    expect(bscscanTxUrl("0x" + "0".repeat(64))).toBe(null);
  });
  it("checksums token urls", () => {
    expect(bscscanTokenUrl("0x55d398326f99059ff775485246999027b3197955")).toBe(
      "https://bscscan.com/token/0x55d398326f99059fF775485246999027B3197955"
    );
    expect(bscscanTokenUrl("garbage")).toBe(null);
  });
});

describe("feeToPercent", () => {
  it("converts v3 fee units", () => {
    expect(feeToPercent(2500)).toBe("0.25%");
    expect(feeToPercent(100)).toBe("0.01%");
    expect(feeToPercent(67)).toBe("0.0067%");
  });
});

describe("price math (real NEX/BSC-USD pool)", () => {
  // Initialize 事件里的 sqrtPriceX96，token0=NEX(18) token1=BSC-USD(18)
  const sqrt = "97034285709124592626698884";
  it("forward ~ 0.0000015 BSC-USD per NEX", () => {
    const fwd = Number(priceFromSqrtX96(sqrt, 18, 18));
    expect(fwd).toBeGreaterThan(1e-6);
    expect(fwd).toBeLessThan(2e-6);
  });
  it("inverse ~ 666,666 NEX per BSC-USD", () => {
    const inv = Number(inversePriceFromSqrtX96(sqrt, 18, 18));
    expect(inv).toBeGreaterThan(600000);
    expect(inv).toBeLessThan(700000);
  });
  it("formatPrices humanizes both directions", () => {
    const p = formatPrices(sqrt, 18, 18);
    expect(Number(p.forward)).toBeCloseTo(0.0000015, 8);
    expect(p.inverse).toContain(",");
  });
});

describe("price display (real STRN pool, USDT is token0)", () => {
  // 2026-12 BSC 区块 138240811 的 Initialize 事件：currency0 = USDT(18)，currency1 = STRN(18)。
  // PancakeSwap 池子页显示 0.075 USDT = 1 STRN；旧版按固定 2 位小数显示成了 0.08。
  const sqrt = "289300345324985299295434785749";
  const usdt = { address: "0x55d398326f99059fF775485246999027B3197955", symbol: "USDT" };
  const strn = { address: "0x9b0189B80C7041c98cE354531e039b8f0fa7258D", symbol: "STRN" };

  it("formats both directions with significant digits, not fixed decimals", () => {
    expect(formatPrices(sqrt, 18, 18)).toEqual({ forward: "13.3333", inverse: "0.075" });
  });

  it("orients the pair as token / quote, like the PancakeSwap pool page", () => {
    const view = orientPool(usdt, strn, formatPrices(sqrt, 18, 18));
    expect(view.pair).toBe("STRN / USDT");
    expect(view.base).toBe(strn);
    expect(view.quote).toBe(usdt);
    expect(view.basePrice).toBe("0.075");
    expect(view.quotePrice).toBe("13.3333");
  });
});

describe("formatPrice", () => {
  it("keeps 6 significant digits instead of a fixed number of decimals", () => {
    expect(formatPrice(0.075)).toBe("0.075");
    expect(formatPrice(0.0749999999999)).toBe("0.075");
    expect(formatPrice(0.123456789)).toBe("0.123457");
    expect(formatPrice(13.333333333)).toBe("13.3333");
    expect(formatPrice(1.5)).toBe("1.5");
  });
  it("shows tiny prices in full, without exponent notation", () => {
    expect(formatPrice(0.0000015)).toBe("0.0000015");
    expect(formatPrice(0.00000123456789)).toBe("0.00000123457");
    expect(formatPrice(1e-9)).toBe("0.000000001");
  });
  it("uses thousands separators for large values", () => {
    expect(formatPrice(666666.666)).toBe("666,667");
    expect(formatPrice(1234.5678)).toBe("1,234.57");
    expect(formatPrice(1000)).toBe("1,000");
  });
  it("trims values that round up to a whole number", () => {
    expect(formatPrice(0.99999999)).toBe("1");
  });
  it("handles zero and non-finite", () => {
    expect(formatPrice(0)).toBe("0");
    expect(formatPrice("x")).toBe("x");
  });
});

describe("orientPool", () => {
  const prices = { forward: "F", inverse: "I" };
  const tok = (address, symbol) => ({ address, symbol });
  const USDT = tok("0x55d398326f99059fF775485246999027B3197955", "USDT");
  const WBNB = tok("0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", "WBNB");
  const BNB = tok(ethers.ZeroAddress, "BNB");
  const NEX = tok("0x1111111111111111111111111111111111111111", "NEX");
  const ABC = tok("0x2222222222222222222222222222222222222222", "ABC");

  it("keeps the order when token1 is the quote token", () => {
    const v = orientPool(NEX, USDT, prices);
    expect([v.pair, v.basePrice, v.quotePrice]).toEqual(["NEX / USDT", "F", "I"]);
  });
  it("flips when token0 is the quote token", () => {
    const v = orientPool(USDT, NEX, prices);
    expect([v.pair, v.basePrice, v.quotePrice]).toEqual(["NEX / USDT", "I", "F"]);
  });
  it("prefers stablecoins over BNB as the quote", () => {
    expect(orientPool(USDT, WBNB, prices).pair).toBe("WBNB / USDT");
    expect(orientPool(WBNB, USDT, prices).pair).toBe("WBNB / USDT");
  });
  it("treats WBNB and native BNB as quotes for other tokens", () => {
    expect(orientPool(BNB, NEX, prices).pair).toBe("NEX / BNB");
    expect(orientPool(WBNB, NEX, prices).pair).toBe("NEX / WBNB");
  });
  it("keeps the order when neither side is a known quote token", () => {
    expect(orientPool(NEX, ABC, prices).pair).toBe("NEX / ABC");
  });
  it("works without prices (update messages)", () => {
    const v = orientPool(USDT, NEX, null);
    expect(v.base).toBe(NEX);
    expect(v.basePrice).toBe(null);
  });
  it("matches quote tokens case-insensitively", () => {
    expect(quoteRank(USDT.address.toLowerCase())).toBe(quoteRank(USDT.address));
    expect(quoteRank(NEX.address)).toBe(0);
  });
});

describe("shortPoolId", () => {
  it("keeps head and tail of a poolId", () => {
    const pid = "0xae74941d0ff92e1e6c26a11fa0762ef29b87786e60daf62be00477288ec41abd";
    expect(shortPoolId(pid)).toBe("0xae74941d...8ec41abd");
  });
});

describe("formatUiTime", () => {
  it("formats Beijing time without seconds and labels it with UTC offset", () => {
    // 1779285600 = 2026-05-20 22:00 (UTC+8)
    expect(formatUiTime(1779285600, "Asia/Shanghai")).toBe("2026/05/20 22:00 北京 (UTC+8)");
  });
});

describe("humanizeNumberString", () => {
  it("adds thousands separators and trims decimals", () => {
    expect(humanizeNumberString("1234567.8900", 2)).toBe("1,234,567.89");
    expect(humanizeNumberString("1000", 2)).toBe("1,000");
    expect(humanizeNumberString("0.0000015", 12)).toBe("0.0000015");
  });
});

describe("buildPoolKeyboard", () => {
  const pid = "0xae74941d0ff92e1e6c26a11fa0762ef29b87786e60daf62be00477288ec41abd";
  const realTx = "0x5db301b4c278b6eb54d6c361f8c5a6bd459fbc3c3caedccca8c1912285195456";
  it("includes pool + tx buttons", () => {
    const kb = buildPoolKeyboard({ poolId: pid, txHash: realTx });
    expect(kb.inline_keyboard[0]).toHaveLength(2);
  });
  it("drops the BscScan button for the zero-hash sample", () => {
    const kb = buildPoolKeyboard({ poolId: pid, txHash: "0x" + "0".repeat(64) });
    expect(kb.inline_keyboard[0]).toHaveLength(1);
  });
  it("adds a filtered second row", () => {
    const kb = buildPoolKeyboard({
      poolId: pid,
      txHash: realTx,
      secondRow: [
        {
          text: "Token0",
          url: "https://bscscan.com/token/0x0000000000000000000000000000000000000001"
        },
        { text: "bad", url: null }
      ]
    });
    expect(kb.inline_keyboard).toHaveLength(2);
    expect(kb.inline_keyboard[1]).toHaveLength(1);
  });
  it("returns undefined when nothing to show", () => {
    expect(buildPoolKeyboard({ poolId: null, txHash: "0x" + "0".repeat(64) })).toBeUndefined();
  });
});

describe("findFirstNonceIncrease", () => {
  // 钱包在这些区块各发了一笔交易：nonce(b) = 区块号 ≤ b 的交易数
  const nonceFor = (txBlocks) => async (b) => txBlocks.filter((x) => x <= b).length;

  it("finds the block holding the first new tx", async () => {
    const nonceAt = nonceFor([105, 140]);
    expect(await findFirstNonceIncrease(100, 200, 0, nonceAt)).toBe(105);
    expect(await findFirstNonceIncrease(105, 200, 1, nonceAt)).toBe(140);
  });

  it("handles the tx sitting at either edge of the range", async () => {
    expect(await findFirstNonceIncrease(100, 122, 0, nonceFor([101]))).toBe(101);
    expect(await findFirstNonceIncrease(100, 122, 0, nonceFor([122]))).toBe(122);
    expect(await findFirstNonceIncrease(100, 101, 0, nonceFor([101]))).toBe(101);
  });

  it("treats several txs in one block as one hit", async () => {
    expect(await findFirstNonceIncrease(0, 50, 3, nonceFor([1, 2, 3, 30, 30]))).toBe(30);
  });

  it("only probes about log2(range) blocks", async () => {
    let calls = 0;
    const base = nonceFor([1234]);
    const nonceAt = async (b) => {
      calls++;
      return base(b);
    };
    expect(await findFirstNonceIncrease(1000, 2000, 0, nonceAt)).toBe(1234);
    expect(calls).toBeLessThanOrEqual(10);
  });

  it("rejects an empty range and propagates RPC errors", async () => {
    await expect(findFirstNonceIncrease(5, 5, 0, nonceFor([]))).rejects.toThrow();
    const failing = async () => {
      throw new Error("missing trie node");
    };
    await expect(findFirstNonceIncrease(0, 10, 0, failing)).rejects.toThrow("missing trie node");
  });
});

describe("RPC url helpers", () => {
  const PUB = "https://bsc-rpc.publicnode.com";
  const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  it("appends the public fallback once, keeping order", () => {
    expect(parseRpcUrls(`https://rpc.ankr.com/bsc/${KEY}`, PUB)).toEqual([
      `https://rpc.ankr.com/bsc/${KEY}`,
      PUB
    ]);
    expect(parseRpcUrls(` ${PUB}/ , https://bsc-dataseed.binance.org`, PUB)).toEqual([
      PUB,
      "https://bsc-dataseed.binance.org"
    ]);
  });

  it("falls back to the public RPC when RPC_URL is empty or missing", () => {
    expect(parseRpcUrls("", PUB)).toEqual([PUB]);
    expect(parseRpcUrls(undefined, PUB)).toEqual([PUB]);
  });

  it("hides keys in RPC urls", () => {
    expect(maskRpcUrl(`https://rpc.ankr.com/bsc/${KEY}`)).toBe("https://rpc.ankr.com/bsc/***");
    expect(maskRpcUrl("https://bsc-mainnet.nodereal.io/v1/0123456789abcdef0123456789abcdef")).toBe(
      "https://bsc-mainnet.nodereal.io/v1/***"
    );
    expect(maskRpcUrl("https://x.example/rpc?apikey=secret")).toBe("https://x.example/rpc?***");
    expect(maskRpcUrl("https://user:pass@x.example/bsc")).toBe("https://x.example/bsc");
    expect(maskRpcUrl(PUB)).toBe(PUB);
    expect(maskRpcUrl("https://1rpc.io/bnb")).toBe("https://1rpc.io/bnb");
    expect(maskRpcUrl("not a url")).toBe("***");
  });

  it("masks urls inside ethers error text", () => {
    const msg = `server response 401 Unauthorized (info={ "requestUrl": "https://rpc.ankr.com/bsc/${KEY}" })`;
    const out = maskUrlsInText(msg);
    expect(out).not.toContain(KEY);
    expect(out).toContain("https://rpc.ankr.com/bsc/***");
  });
});
