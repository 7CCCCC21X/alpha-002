import { ethers } from "ethers";

export const PANCAKE_POOL_BASE = "https://pancakeswap.finance/liquidity/pool/bsc";
export const BSCSCAN_BASE = "https://bscscan.com";

// ---------------- ABI / selectors ----------------

export const HOOK_ABI = [
  {
    type: "function",
    name: "initializePool",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "key",
        type: "tuple",
        components: [
          { name: "currency0", type: "address" },
          { name: "currency1", type: "address" },
          { name: "hooks", type: "address" },
          { name: "poolManager", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "parameters", type: "bytes32" }
        ]
      },
      { name: "startTimestamp", type: "uint256" },
      { name: "sqrtPriceX96", type: "uint160" }
    ],
    outputs: []
  },
  {
    type: "function",
    name: "addPoolOwners",
    stateMutability: "nonpayable",
    inputs: [
      { name: "poolId", type: "bytes32" },
      { name: "owners", type: "address[]" }
    ],
    outputs: []
  },
  {
    type: "function",
    name: "setPoolStartedTimestamp",
    stateMutability: "nonpayable",
    inputs: [
      { name: "poolId", type: "bytes32" },
      { name: "timestamp", type: "uint256" }
    ],
    outputs: []
  }
];

export const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)"
];

// PancakeSwap Infinity CL Pool Manager：读取当前价格 / tick / fee，以及 Initialize 事件
export const CL_POOL_MANAGER_ABI = [
  "function getSlot0(bytes32 id) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, address hooks, uint24 fee, bytes32 parameters, uint160 sqrtPriceX96, int24 tick)"
];

const clPoolManagerIface = new ethers.Interface(CL_POOL_MANAGER_ABI);

// 从交易回执的日志里解析 CLPoolManager 的 Initialize 事件。
// Hook 会改写 PoolKey 再调用 PoolManager，所以真实 poolId / fee / sqrtPriceX96
// 必须以这个事件为准，而不是 Hook 函数入参自己算。
// 先按 poolManager 地址匹配，找不到再放宽到任意地址。
export function parseCLInitializeEvent(logs, expectedPoolManager) {
  if (!Array.isArray(logs)) return null;
  let expected = null;
  try {
    expected = ethers.getAddress(expectedPoolManager).toLowerCase();
  } catch {}

  const scan = (filterAddr) => {
    for (const log of logs) {
      if (filterAddr && log.address?.toLowerCase() !== filterAddr) continue;
      let ev;
      try {
        ev = clPoolManagerIface.parseLog({ topics: Array.from(log.topics || []), data: log.data });
      } catch {
        continue;
      }
      if (ev?.name !== "Initialize") continue;
      return {
        poolId: String(ev.args.id).toLowerCase(),
        currency0: ethers.getAddress(ev.args.currency0),
        currency1: ethers.getAddress(ev.args.currency1),
        hooks: ethers.getAddress(ev.args.hooks),
        fee: ev.args.fee,
        parameters: ev.args.parameters,
        sqrtPriceX96: ev.args.sqrtPriceX96,
        tick: ev.args.tick
      };
    }
    return null;
  };

  return scan(expected) || (expected ? scan(null) : null);
}

export const CL_INITIALIZE_TOPIC = clPoolManagerIface
  .getEvent("Initialize")
  .topicHash.toLowerCase();

// 过滤 Initialize 日志：只保留 hooks 在 alphaHooks（小写地址集合）里的池子，返回解析结果数组。
// 用于直接扫 CLPoolManager 的 eth_getLogs —— 很多 Alpha 池子是项目方钱包经 CLPositionManager
// multicall 建的（不走 Hook.initializePool，也不是操作钱包发起），只能靠事件发现。
export function filterAlphaInitializeLogs(logs, alphaHooks) {
  if (!Array.isArray(logs)) return [];
  const out = [];
  for (const log of logs) {
    const ev = parseCLInitializeEvent([log], null);
    if (!ev) continue;
    if (alphaHooks && alphaHooks.size && !alphaHooks.has(ev.hooks.toLowerCase())) continue;
    out.push({
      ...ev,
      poolManager: ethers.getAddress(log.address),
      txHash: log.transactionHash,
      blockNumber: Number(log.blockNumber),
      logIndex: Number(log.logIndex ?? log.index ?? 0)
    });
  }
  return out.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
}

// RPC_URL 可逗号分隔多个，按顺序使用；末尾自动补上兜底 RPC（已在列表里就不重复）。
export function parseRpcUrls(raw, fallback) {
  const list = [...String(raw ?? "").split(","), fallback ?? ""]
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return [...new Set(list)];
}

// 隐藏 RPC 地址里的 Key（日志 / /status 用）：路径里 ≥16 位的段和整个查询串换成 ***，用户名密码丢掉。
// https://rpc.ankr.com/bsc/<key> → https://rpc.ankr.com/bsc/***
export function maskRpcUrl(url) {
  try {
    const u = new URL(url);
    const path = u.pathname
      .split("/")
      .map((seg) => (seg.length >= 16 ? "***" : seg))
      .join("/");
    return `${u.protocol}//${u.host}${path === "/" ? "" : path}${u.search ? "?***" : ""}`;
  } catch {
    return "***";
  }
}

// 把一段文字里出现的 URL 全部按 maskRpcUrl 打码（ethers 的报错信息里带完整请求地址，含 Key）
export function maskUrlsInText(text) {
  return String(text).replace(/https?:\/\/[^\s"'\\<>]+/g, (m) => maskRpcUrl(m));
}

// nonce 闸门用：EOA 每发一笔交易（成功或失败）nonce 都 +1，所以 nonce 随区块单调不减。
// 已知 nonceAt(lo) === n0 且 nonceAt(hi) > n0 时，在 (lo, hi] 里二分出 nonce 首次大于 n0 的区块：
// 该块里一定有这个钱包发的交易，而 (lo, 该块-1] 里一笔都没有，不用拉区块。
// nonceAt: async (blockNumber) => number。返回该区块号；调用 nonceAt 约 log2(hi-lo) 次。
export async function findFirstNonceIncrease(lo, hi, n0, nonceAt) {
  if (!(hi > lo)) throw new Error(`findFirstNonceIncrease: 区间无效 (${lo}, ${hi}]`);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await nonceAt(mid)) > n0) hi = mid;
    else lo = mid;
  }
  return hi;
}

// CLAlphaHook 自己也会 emit PoolStartedAtUpdated(bytes32 indexed poolId, uint256 startedTimestamp, address operator)
// 里面带真实 poolId 和准确的开始时间，可作为 poolId 的备用来源 + 准确开始时间。
export const HOOK_EVENT_ABI = [
  "event PoolStartedAtUpdated(bytes32 indexed poolId, uint256 startedTimestamp, address operator)"
];

const hookEventIface = new ethers.Interface(HOOK_EVENT_ABI);

export function parseHookPoolStartedEvent(logs, hookAddress) {
  if (!Array.isArray(logs)) return null;
  let expected = null;
  try {
    expected = ethers.getAddress(hookAddress).toLowerCase();
  } catch {}

  const scan = (filterAddr) => {
    for (const log of logs) {
      if (filterAddr && log.address?.toLowerCase() !== filterAddr) continue;
      let ev;
      try {
        ev = hookEventIface.parseLog({ topics: Array.from(log.topics || []), data: log.data });
      } catch {
        continue;
      }
      if (ev?.name !== "PoolStartedAtUpdated") continue;
      return {
        poolId: String(ev.args.poolId).toLowerCase(),
        startedTimestamp: ev.args.startedTimestamp,
        operator: ethers.getAddress(ev.args.operator)
      };
    }
    return null;
  };

  return scan(expected) || (expected ? scan(null) : null);
}

export const iface = new ethers.Interface(HOOK_ABI);
const abiCoder = ethers.AbiCoder.defaultAbiCoder();
export const SEL_INIT_POOL = iface.getFunction("initializePool").selector.toLowerCase();
export const SEL_ADD_OWNERS = iface.getFunction("addPoolOwners").selector.toLowerCase();
export const SEL_SET_STARTED = iface.getFunction("setPoolStartedTimestamp").selector.toLowerCase();

// 返回命中的方法名（initializePool / addPoolOwners / setPoolStartedTimestamp）或 null
export function matchedMethod(data) {
  const d = (data || "").toLowerCase();
  if (d.startsWith(SEL_INIT_POOL)) return "initializePool";
  if (d.startsWith(SEL_ADD_OWNERS)) return "addPoolOwners";
  if (d.startsWith(SEL_SET_STARTED)) return "setPoolStartedTimestamp";
  return null;
}

// PancakeSwap Infinity poolId = keccak256(abi.encode(PoolKey))
export function computePoolId(currency0, currency1, hooks, poolManager, fee, parameters) {
  try {
    return ethers
      .keccak256(
        abiCoder.encode(
          ["address", "address", "address", "address", "uint24", "bytes32"],
          [currency0, currency1, hooks, poolManager, fee, parameters]
        )
      )
      .toLowerCase();
  } catch {
    return null;
  }
}

// ---------------- URL helpers ----------------

export function isValidPoolId(poolId) {
  return /^0x[a-fA-F0-9]{64}$/.test(String(poolId));
}

export function isTxHash(hash) {
  return typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash) && !/^0x0+$/.test(hash);
}

export function pancakePoolUrl(poolId) {
  return isValidPoolId(poolId) ? `${PANCAKE_POOL_BASE}/${String(poolId).toLowerCase()}` : null;
}

export function bscscanTxUrl(txHash) {
  return isTxHash(txHash) ? `${BSCSCAN_BASE}/tx/${txHash}` : null;
}

export function bscscanAddressUrl(address) {
  try {
    return `${BSCSCAN_BASE}/address/${ethers.getAddress(address)}`;
  } catch {
    return null;
  }
}

export function bscscanTokenUrl(address) {
  try {
    return `${BSCSCAN_BASE}/token/${ethers.getAddress(address)}`;
  } catch {
    return null;
  }
}

// ---------------- formatting ----------------

export function shortAddr(addr) {
  const s = String(addr);
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

export function escapeHtml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function formatUnixTimestamp(ts, timezone = "Asia/Taipei") {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return String(ts);
  try {
    return (
      new Intl.DateTimeFormat("zh-CN", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
      }).format(new Date(n * 1000)) + ` (${timezone})`
    );
  } catch {
    return new Date(n * 1000).toISOString();
  }
}

export function formatScaledInteger(value, precision) {
  let v = BigInt(value);
  const negative = v < 0n;
  if (negative) v = -v;
  const s = v.toString().padStart(precision + 1, "0");
  const head = s.slice(0, -precision);
  const tail = s.slice(-precision).replace(/0+$/, "");
  return `${negative ? "-" : ""}${head}${tail ? "." + tail : ""}`;
}

// 给十进制字符串加千分位、并限制小数位（用于价格展示）
export function humanizeNumberString(s, maxDecimals = 10) {
  if (s == null) return s;
  let str = String(s);
  const negative = str.startsWith("-");
  if (negative) str = str.slice(1);
  let [intPart, fracPart = ""] = str.split(".");
  intPart = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  fracPart = fracPart.slice(0, maxDecimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${fracPart ? `${intPart}.${fracPart}` : intPart}`;
}

// rawPrice token1/token0 = sqrtPriceX96^2 / 2^192，再按 decimals 换算
export function priceFromSqrtX96(sqrtPriceX96, decimals0, decimals1, precision = 30) {
  const sqrt = BigInt(sqrtPriceX96.toString());
  const scale = 10n ** BigInt(precision);
  const numerator = sqrt * sqrt * 10n ** BigInt(decimals0) * scale;
  const denominator = 2n ** 192n * 10n ** BigInt(decimals1);
  return formatScaledInteger(numerator / denominator, precision);
}

export function inversePriceFromSqrtX96(sqrtPriceX96, decimals0, decimals1, precision = 30) {
  const sqrt = BigInt(sqrtPriceX96.toString());
  if (sqrt === 0n) return null;
  const scale = 10n ** BigInt(precision);
  const numerator = 2n ** 192n * 10n ** BigInt(decimals1) * scale;
  const denominator = sqrt * sqrt * 10n ** BigInt(decimals0);
  return formatScaledInteger(numerator / denominator, precision);
}

// 返回 { forward, inverse } 两个方向的展示价格：forward = 1 token0 ≈ ? token1，inverse = 1 token1 ≈ ? token0。
// 两个方向都按有效数字格式化：哪边是 USDT 取决于地址大小（USDT 地址小时它是 token0），不能假设某个方向一定是小数。
export function formatPrices(sqrtPriceX96, decimals0, decimals1) {
  try {
    const fwd = Number(priceFromSqrtX96(sqrtPriceX96, decimals0, decimals1));
    const inv = Number(inversePriceFromSqrtX96(sqrtPriceX96, decimals0, decimals1));
    return { forward: formatPrice(fwd), inverse: formatPrice(inv) };
  } catch {
    return null;
  }
}

// 价格展示：按有效数字（默认 6 位）取舍而不是固定小数位，去掉末尾的 0，不用科学计数法，≥1 的加千分位。
// 0.075 → "0.075"，13.3333333 → "13.3333"，0.0000015 → "0.0000015"，666666.67 → "666,667"
export function formatPrice(value, sig = 6) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (n === 0) return "0";
  const intDigits = Math.floor(Math.log10(Math.abs(n))) + 1; // 小于 1 时 ≤ 0（0.075 → -1）
  const decimals = Math.min(100, Math.max(0, sig - intDigits));
  if (Math.abs(n) >= 1) return n.toLocaleString("en-US", { maximumFractionDigits: decimals });
  return n.toFixed(decimals).replace(/\.?0+$/, "");
}

// BSC 上常见的计价币（小写地址 → 优先级，越大越像「计价币」）。2026-12 链上核对过 symbol。
// 原生 BNB 在 PancakeSwap Infinity 里是 address(0)。
const QUOTE_TOKEN_RANK = new Map([
  ["0x55d398326f99059ff775485246999027b3197955", 2], // USDT（BSC-USD）
  ["0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", 2], // USDC
  ["0xe9e7cea3dedca5984780bafc599bd69add087d56", 2], // BUSD
  ["0xc5f0f7b66764f6ec8c8dff7ba683102295e16409", 2], // FDUSD
  ["0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", 2], // USD1
  ["0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", 1], // WBNB
  ["0x0000000000000000000000000000000000000000", 1] // 原生 BNB
]);

export function quoteRank(address) {
  return QUOTE_TOKEN_RANK.get(String(address || "").toLowerCase()) ?? 0;
}

// 按「代币 / 计价币」组织展示（PancakeSwap 页面也是这个方向：0.075 USDT = 1 STRN）。
// t0 / t1：{ address, symbol, decimals }；prices：formatPrices 的结果。
// token1 更像计价币（或两边一样）时保持原顺序；token0 是计价币（如 USDT 地址更小）时翻转。
// 返回 { base, quote, pair: "代币 / 计价币", basePrice: 1 代币 ≈ ? 计价币, quotePrice: 1 计价币 ≈ ? 代币 }
export function orientPool(t0, t1, prices) {
  const flip = quoteRank(t0?.address) > quoteRank(t1?.address);
  const base = flip ? t1 : t0;
  const quote = flip ? t0 : t1;
  return {
    base,
    quote,
    pair: `${base?.symbol} / ${quote?.symbol}`,
    basePrice: prices ? (flip ? prices.inverse : prices.forward) : null,
    quotePrice: prices ? (flip ? prices.forward : prices.inverse) : null
  };
}

export function shortHash(value, head = 6, tail = 4) {
  const s = String(value || "");
  return s.length <= head + tail ? s : `${s.slice(0, head)}...${s.slice(-tail)}`;
}

export function shortPoolId(poolId) {
  return shortHash(poolId, 10, 8);
}

const TZ_LABELS = {
  "Asia/Shanghai": "北京",
  "Asia/Taipei": "台北",
  "Asia/Hong_Kong": "香港",
  UTC: "UTC"
};

// 紧凑展示时间（无秒），带友好时区标签和 UTC 偏移，例如 "2026/05/20 22:00 北京 (UTC+8)"
export function formatUiTime(ts, timezone = "Asia/Shanghai") {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return String(ts);
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "shortOffset"
    }).formatToParts(new Date(n * 1000));
    const g = (t) => parts.find((p) => p.type === t)?.value || "";
    const label = TZ_LABELS[timezone] || timezone;
    const offset = (g("timeZoneName") || "").replace("GMT", "UTC");
    return `${g("year")}/${g("month")}/${g("day")} ${g("hour")}:${g("minute")} ${label}${offset ? ` (${offset})` : ""}`;
  } catch {
    return new Date(n * 1000).toISOString();
  }
}

export function feeToPercent(fee) {
  const n = Number(fee);
  if (!Number.isFinite(n)) return String(fee);
  return `${n / 10000}%`;
}

export function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [d ? `${d}天` : "", h ? `${h}时` : "", m ? `${m}分` : "", `${sec}秒`]
    .filter(Boolean)
    .join("");
}

// ---------------- Telegram inline keyboard ----------------

// secondRow: [{ text, url }]，url 为空的按钮会被过滤
export function buildPoolKeyboard({ poolId, txHash, secondRow = [] } = {}) {
  const rows = [];
  const r1 = [];
  const purl = pancakePoolUrl(poolId);
  if (purl) r1.push({ text: "🥞 Alpha 池子", url: purl });
  const turl = bscscanTxUrl(txHash);
  if (turl) r1.push({ text: "🔎 BscScan Tx", url: turl });
  if (r1.length) rows.push(r1);
  const r2 = (secondRow || []).filter((b) => b && b.url);
  if (r2.length) rows.push(r2);
  return rows.length ? { inline_keyboard: rows } : undefined;
}
