# BSC InitializePool / AddPoolOwners Telegram 监听机器人

监听 BSC 链上某个合约的 `initializePool` 与 `addPoolOwners` 调用，命中后把新池 / 加管理员信息推送到 Telegram。
默认监听 PancakeSwap Infinity 的 `CLAlphaHook` 合约 `0xb0bb171D333569CfD28a37F5c5DdDAAa90aD46af`，
并默认只推送由 `0xb55eDCBEc988931a1f25f541B1C09F7AB817CD9E` 发起的交易（可关闭）。

- 监听的是**已确认区块**（可配置确认数），稳定性比 pending/mempool 高。
- **数据源可切换**（`DATA_SOURCE`）：`rpc`（默认，配免费公共 RPC 零成本、无需 Key、无月度额度可耗尽；**nonce 省流**让空闲时每轮只有 3 次轻量调用）、`nodereal` 免费索引 API（免费月额度较小，10 秒轮询会超额）、`ankr` Advanced API（需开通权限）、`etherscan`（付费才含 BSC）。
- **免费 RPC 首选 `https://bsc-rpc.publicnode.com`**：2026-11 实测唯一一个免 Key、所有查询都正常的公共端点（见下方「免费 RPC 实测」）。
- 自带 Telegram 命令菜单、白名单权限控制，可拉进群使用。
- 每个 poolId 都附 PancakeSwap 池子链接和内联按钮；`/pool` 还能读链上**当前价格**。
- 池子信息持久化到 `pools.json`，重启后历史池子仍能显示币对。
- Telegram 推送失败会重试，并且不前进游标，避免漏告警。
- 无需公网 webhook（用 `getUpdates` 长轮询），适合直接部署到 Railway。

## 监听的方法

| 方法 | 选择器 | 推送内容 |
|---|---|---|
| `initializePool(PoolKey key, uint256 startTimestamp, uint160 sqrtPriceX96)` | `0x57c036db` | 🚨 上线前信号：币对、状态、双向价格、Token0/1 合约地址、开始时间、PoolId、区块、Tx |
| `addPoolOwners(bytes32 poolId, address[] owners)` | `0xfe7815ed` | 🟠 加管理员：PoolId、PancakeSwap 链接、新增 Owners、调用者（缓存命中时补充币对/Fee） |

### 经 CLPositionManager 建的池子（Initialize 事件扫描）

不少 Alpha 池子**不走** `Hook.initializePool`：由项目方钱包经 CLPositionManager `multicall`
（`initializePool` + 加流动性）直接建池，交易的 From 不是操作钱包、方法选择器也不匹配，所以按交易过滤会漏掉，
只能看到之后操作钱包发的 `setPoolStartedTimestamp`（且显示「未知池子」）。

为此机器人每轮会额外对 CLPoolManager（`CL_POOL_MANAGER`，默认 `0xa0ffb9c1…058b`）跑 `eth_getLogs`
拉 `Initialize` 事件，`hooks` 命中 `ALPHA_HOOKS`（默认 `0xb0BAa371…434d0f`、`0xb0bb171D…aD46af`，逗号分隔，留空关闭）就推送新池，
并缓存币对，后续开盘时间 / 加管理员消息能显示币对并回复在新池消息下。已缓存的 poolId 不会重复推送。
单次 `eth_getLogs` 最多覆盖 `INIT_LOGS_MAX_RANGE`（默认 2000）块。`/import` 也支持这类建池交易的哈希。

这一步依赖 RPC 支持 `eth_getLogs`。有的免费 RPC 不支持（如币安官方 `bsc-dataseed.binance.org` 一律返回
`limit exceeded`）：连续 3 轮查询失败后机器人会**跳过事件扫描、继续扫交易**，不会卡住；`/status` 的
「Initialize 事件扫描」会显示 ⚠️，这时经 CLPositionManager 建的池子收不到，换成 publicnode 即可。

### poolId 以链上事件为准（重要）

Hook 合约（CLAlphaHook）会**改写 PoolKey 再调用 PoolManager**，所以从 Hook 函数入参自己算出来的
poolId / fee 跟链上真实值**不一致**。机器人解析交易回执里 **CLPoolManager 的 `Initialize` 事件**，
以事件里的 `id`（真实 poolId）、`fee`、`sqrtPriceX96`、`currency0/1` 为准；只有在拿不到事件时才回退到入参计算。

这样 `initializePool` 显示的 PoolId 就和后续 `addPoolOwners` 引用的 poolId 一致，两条消息能正确关联。

此外，Hook 自己还会 emit `PoolStartedAtUpdated(bytes32 indexed poolId, uint256 startedTimestamp, address operator)`，
机器人用它作为 poolId 的备用来源，并用 `startedTimestamp` 作为准确的「开始时间」。两个事件的 topic0 都已和链上实际日志核对一致。

### addPoolOwners 回复初始化消息

同一个 poolId 的 `addPoolOwners` 告警会以 Telegram **回复**的形式挂在该池子的「新池初始化」消息下面，
一眼就能看出是同一个池子的后续权限变更（前提是初始化消息在本次运行内推送过；message_id 记在内存里）。

### poolId 与币对关联

看到 `initializePool` 时，机器人按 PancakeSwap Infinity 规则 `keccak256(abi.encode(PoolKey))` 计算 poolId，
并缓存该池的 Token0 / Token1 / Fee。之后命中**同一 poolId** 的 `addPoolOwners` 时，告警会自动补上币对信息。

poolId → 币对的映射会写入 `pools.json` 持久化，因此：

- 监听到 `initializePool` 时缓存并落盘；启动时从 `pools.json` 载入。
- 重启后命中的 `addPoolOwners` 仍能显示币对（只要这个池子之前被监听到或用 `/import` 导入过）。
- 完全没记录过的历史池子，`addPoolOwners` 只显示 poolId，可用 `/import <initializePool 交易哈希>` 补齐。
- poolId 计算用的是标准 v4 / Infinity 编码方案。可用 `/preview <initializePool 交易哈希>` 比对算出的 PoolId 是否与链上 Initialize 事件里的 id 一致来验证。

### PancakeSwap 池子链接与按钮

只要有 poolId，就能直接拼出池子链接，无需额外查询：

```
https://pancakeswap.finance/liquidity/pool/bsc/<poolId>
```

底部内联按钮第一行都是 **🥞 Alpha 池子**（链到 PancakeSwap 池子）/ **🔎 BscScan Tx**：

- `initializePool`：正文直接显示两个代币的合约地址（可一键复制），不再放代币按钮；
- `addPoolOwners`：第二行 `[👤 Owner] [🧩 Hook 合约]`；
- `/pool`：第二行 `[Token0] [Token1]`（链到 BscScan 代币页）；
- 示例预览的零哈希交易不显示 BscScan Tx 按钮。

## Telegram 命令

启动时会自动注册命令菜单（输入框旁的菜单按钮）。

| 命令 | 权限 | 说明 |
|---|---|---|
| `/help`（`/start`） | 所有人 | 显示帮助与命令列表 |
| `/id` | 所有人 | 查看你的 TG 用户 ID 和当前会话 ID（用来配白名单） |
| `/status` | 白名单 | 运行状态：链 ID、监听合约、From 过滤、最新块、已扫到哪、落后多少、检查间隔、运行时长 |
| `/test` | 白名单 | 检查 RPC（报最新块和延迟）并向所有告警会话发测试消息确认推送可用 |
| `/check <txHash>` | 白名单 | 检查这笔交易是否命中推送规则：逐项给出 To / 方法 / From 过滤 / 交易状态，并给结论；命中则附上会推送的内容 |
| `/preview [txHash]` | 白名单 | 不带参数渲染示例告警；带 txHash 则拉真实交易解码后预览（不校验 From） |
| `/pool <poolId>` | 白名单 | 查询池子：币对、PancakeSwap 链接、初始价格、链上**当前价格**（读 `getSlot0`）、Init Tx |
| `/import <txHash>` | 白名单 | 把历史 `initializePool` 交易解码并导入 `pools.json`，之后 `/pool` 和 `addPoolOwners` 都能用 |
| `/last [n]` | 白名单 | 查看最近 n 条告警（默认 5，最多 20） |
| `/subscribe` | 白名单 | 让当前会话/群开始接收告警（持久化到 `subscribers.json`） |
| `/unsubscribe` | 白名单 | 取消当前会话/群的订阅 |
| `/subscribers` | 白名单 | 列出所有收件会话（固定 + 订阅）和白名单 ID |

只有白名单内的用户能用控制命令，其它人无法控制本机器人。

### 订阅 / 收件会话

告警会推给两类会话：环境变量 `TG_CHAT_ID` 里固定配置的，加上动态订阅的（去重）。

- **拉机器人进群** → 机器人自动问候 → 白名单用户在群里发 `/subscribe`（或 `/subscribe@bot`），该群就开始收告警，无需改环境变量、无需重启。
- `/unsubscribe` 退订；机器人被踢出群时会自动退订。
- `/subscribers` 查看当前所有收件会话和白名单；`/status` 也会显示数量。
- 想知道群的 chat_id：在群里发 `/id@bot`。
- 订阅列表存到 `SUBSCRIBERS_FILE`（默认 `./subscribers.json`），Railway 上记得放到 Volume 才能重启不丢。

### 回复快捷输入（不用重复打命令）

`/import`、`/pool`、`/check` 可以**不带参数**直接发送，机器人会回一条提示并强制回复（ForceReply）。
你只要**回复那条提示、粘贴哈希 / poolId 发送**即可，不用再敲命令前缀。

> 因为一个 `0x…`（64 位十六进制）既可能是交易哈希也可能是 poolId，无法只凭格式区分，
> 所以用「回复哪条提示」来确定要执行哪个命令。

### 在群里使用

把机器人拉进群即可。群里使用命令需满足以下任一条件：

- 在 [@BotFather](https://t.me/BotFather) → 你的 bot → `Bot Settings` → `Group Privacy` → **Turn off**（关闭隐私模式），或
- 用 `/命令@你的机器人用户名` 的形式发送（机器人会自动识别 `@` 后缀）。

## 环境变量

复制 `.env.example` 为 `.env` 后填写。

| 变量 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `RPC_URL` | | `https://bsc-rpc.publicnode.com` | BSC RPC，可逗号分隔多个、按顺序用。末尾总会自动加 publicnode 兜底：当前 RPC 连续 3 轮读不到最新区块（Key 被停用 / 额度用完 / 宕机）就自动换下一个，不会退出。免费首选就是 publicnode（见「免费 RPC 实测」） |
| `TG_BOT_TOKEN` | ✅ | — | BotFather 给的 token |
| `TG_CHAT_ID` | | 空 | 固定收件会话，逗号分隔多个；可留空改用动态订阅（`/subscribe`） |
| `WHITELIST_IDS` | | 空 | 控制命令白名单（TG 用户 ID，逗号分隔）。留空 = 没人能控制 |
| `TARGET_CONTRACT` | | `0xb0bb171D…46af` | 监听的合约，也就是交易里的 To |
| `FILTER_FROM` | | `0xb55eDCBE…CD9E` | 只推这个地址发起的调用；留空 = 监听所有调用者 |
| `START_BLOCK` | | 空 | 首次启动从哪个区块开始扫；留空则从最新块开始，不推历史 |
| `POLL_MS` | | `10000` | 每隔多少毫秒查一次数据源（默认 10 秒） |
| `DATA_SOURCE` | | `rpc` | 数据源：`rpc`（逐块扫描，配免费公共 RPC 零成本、无需 Key、无月度额度可耗尽，**推荐**）／`nodereal`（免费索引 API，但免费月额度小，10 秒轮询会超额）／`ankr`（需该 Key 开通 Advanced API 权限）／`etherscan`（免费版**不含 BSC**，需付费）。API 类数据源连续 3 轮失败会自动改用 `rpc` |
| `NONCE_GATE` | | `1` | 仅 `rpc` 且设了 `FILTER_FROM`：nonce 省流，操作钱包没发交易就不拉区块；设 `0` 关闭（每块都拉） |
| `RPC_MAX_BLOCKS_PER_TICK` | | `200` | 仅 `rpc`：单轮最多处理多少块 |
| `API_MAX_BLOCKS_PER_TICK` | | `100000` | 仅 API 模式：单轮最多覆盖多少区块，防止落后太多时单轮查询过大 |
| `NODEREAL_API_KEY` / `NODEREAL_API` | | 空 | 仅 `nodereal` |
| `ANKR_API_KEY` | | 空 | 仅 `ankr`：Ankr API Key；留空则自动从 `RPC_URL` 提取 |
| `ANKR_ADVANCED_API` / `ANKR_BLOCKCHAIN` | | `…/multichain` `bsc` | 仅 `ankr` |
| `EXPLORER_API` / `EXPLORER_API_KEY` / `EXPLORER_CHAIN_ID` | | Etherscan V2 | 仅 `etherscan` |
| `CONFIRMATIONS` | | `3` | 确认数，避免链重组；只处理 `latest - N` 之前的块 |
| `RPC_TIMEOUT_MS` | | `15000` | 单次 RPC / 浏览器 API 调用超时（毫秒） |
| `COMMUNITY_NAME` | | `小C聊天群` | 消息结尾引流的群名（可点击的文字） |
| `COMMUNITY_URL` | | `https://t.me/xiaoc236` | 群名指向的链接；留空则不显示页脚 |
| `TIMEZONE` | | `Asia/Shanghai` | 开始时间显示时区（Asia/Shanghai=北京、Asia/Taipei=台北），会带 UTC 偏移 |
| `CURSOR_FILE` | | `./lastBlock.txt` | 游标文件路径（见下方持久化说明） |
| `POOLS_FILE` | | `./pools.json` | 池子缓存文件路径（见下方持久化说明） |
| `SUBSCRIBERS_FILE` | | `./subscribers.json` | 动态订阅会话文件路径（见下方持久化说明） |

## 本地运行

```bash
npm install
cp .env.example .env   # 然后填写 TG_BOT_TOKEN / TG_CHAT_ID 等（RPC_URL 不填默认用免费的 publicnode）
npm start

npm test     # 运行单元测试（vitest）
npm run lint # eslint
npm run format # prettier
```

配置白名单的流程：先启动 → 私聊机器人发 `/id` 拿到你的用户 ID → 填进 `WHITELIST_IDS` → 重启。

测试历史交易：把 `START_BLOCK` 设为目标区块（例如 `99031467`），删掉游标文件 `lastBlock.txt` 再启动。

## 部署到 Railway

1. 打开 [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub repo** → 选择本仓库，分支选 `claude/bsc-initpool-tg-bot-vCd1s`（或合并后的主分支）。
2. 进入 service 的 **Variables**，按上表把变量填进去，至少需要 `TG_BOT_TOKEN`、`TG_CHAT_ID`（建议同时设好 `WHITELIST_IDS`；`RPC_URL` 不填默认用免费的 publicnode）。
3. Railway 会用 Nixpacks 自动构建并执行 `npm start`（见 `railway.json`）。这是常驻 worker，不需要配端口或域名。
4. **持久化游标和池子缓存（推荐）**：Railway 文件系统是临时的，重启会丢失。如需持久化：
   - 在 service 的 **Data / Volumes** 挂载一个 Volume（例如挂到 `/data`）；
   - 增加变量 `CURSOR_FILE=/data/lastBlock.txt`、`POOLS_FILE=/data/pools.json`、`SUBSCRIBERS_FILE=/data/subscribers.json`。

## 工作原理

每隔 `POLL_MS` 毫秒，机器人用一次 `eth_blockNumber` 读取最新区块号，减去 `CONFIRMATIONS` 得到确认后区块，
再按 `DATA_SOURCE` 发现监听地址（`FILTER_FROM`，未设则退回 `TARGET_CONTRACT`）在 `(上次游标, 确认后区块]`
区间内的交易：

- **`rpc`（默认，推荐）**：直接查 RPC。**无需任何 API Key**，配免费公共 RPC 即零成本，且**没有会被耗尽的月度额度**。
  设了 `FILTER_FROM` 时走 **nonce 省流**：EOA 每发一笔交易 nonce 就 +1，所以每轮先比对操作钱包在
  `上次游标` 和 `确认后区块` 两个高度的 nonce——相等就说明这段区间它一笔交易都没发、不可能命中，
  **整段跳过、一个区块都不拉**；不相等才用 nonce 二分定位到含它交易的区块，只拉那几个块。
  空闲时每轮只有 `eth_blockNumber` + `eth_getTransactionCount` + `eth_getLogs` 3 次轻量调用。
  RPC 查不了那个高度的 nonce（落后太多、节点没那么早的状态，如币安官方节点只保留最近一百多块）时，
  自动退回逐块 `eth_getBlockByNumber`，追上后自动恢复。

  > BSC 现在 0.45 秒一块（每 10 秒约 22 块）。不用省流时每轮要拉约 22 个完整区块（约 2.5MB），
  > 一天约 19 万次请求、20GB 以上流量，免费节点迟早限流；省流后一天约 2.6 万次轻量请求、几十 MB 以内的流量。
  > 实测从落后 3000 块开始追，开省流 45 秒追平、只拉了 2 个区块；不开省流 70 秒只推进 600 块、拉了 72MB。
- **`nodereal`**：用 NodeReal 免费索引 API `nr_getTransactionByAddress` 列出监听钱包的对外交易（含 0 值
  合约调用），再用 RPC 逐笔补全 calldata + 查回执。省 RPC，但 NodeReal **免费月额度较小**，24/7 每 10 秒
  轮询会超额（`monthly quota limit`）；要用需调大 `POLL_MS`（如 30~60 秒）或购买 CU。
- **`ankr`**：Ankr Advanced API `ankr_getTransactionsByAddress`，一次调用覆盖整个区间，RPC 用量极低；
  但该 Key 需开通 Advanced API 权限，否则报 `-32052/403`。
- **`etherscan`**：Etherscan V2 `account/txlist`。⚠️ 免费版**已不支持 BSC 等链**（报 “Free API access is
  not supported for this chain”），且 BscScan 独立 API 已废弃，需付费计划。

筛出方法选择器命中、且通过 `FILTER_FROM` / `TARGET_CONTRACT` 过滤的交易，确认 receipt 状态成功后解析参数推送。

- **不漏告警**：命中交易若所有会话都推送失败（含重试），会抛错使游标停在该块之前，下一轮重试。
- **不重复 / 不漏块**：处理完成后才把游标写入 `CURSOR_FILE`；数据源拉取失败则本轮不前进游标。
  负载均衡的公共 RPC 偶尔会把请求打到还没同步到该块的节点（区块返回 null），这也当失败处理、下轮重扫，不会当空块跳过。
- **健壮**：所有链上 / API 调用都包了超时（`RPC_TIMEOUT_MS`），避免单个请求卡死。
- **RPC / 数据源自动兜底**：`RPC_URL` 连续 3 轮读不到最新区块（如 Ankr 报 `API key disabled`）会自动换到下一个 RPC
  （末尾总有 publicnode）；启动时也会按顺序挑第一个能用的，不会因为一个 RPC 坏了就退出。`DATA_SOURCE` 为
  nodereal / ankr / etherscan 时连续 3 轮拉取失败会自动改用 `rpc`。`/status` 会显示当前用的 RPC 和切换原因。
  日志和报错里的 RPC 地址会自动打码（`https://rpc.ankr.com/bsc/***`），不会把 Key 打出来。
- **落后太多**：若数据源长时间失败（如 NodeReal 额度耗尽），游标会停住、`/status` 的「落后」持续增大。
  排除故障后发 **`/resync`**（不带参数=跳到链头，放弃旧积压）即可恢复实时。

> 想抢跑监听“未确认 pending 交易”需要换成支持 BSC pending tx 的 WebSocket RPC，很多公共 BSC RPC 不开放完整 pending 流。

### 免费 RPC 实测（2026-11）

机器人用到的查询：完整区块（`eth_getBlockByNumber`）、`eth_getLogs`（Initialize 事件）、按区块高度查 nonce（省流）。

| 端点（免 Key） | 完整区块 | eth_getLogs | 按区块查 nonce | 结论 |
|---|---|---|---|---|
| `https://bsc-rpc.publicnode.com` | ✅ | ✅ 5 万块范围也正常 | ✅ 近 1 万块 | **推荐** |
| `https://bsc-dataseed.binance.org` | ✅ | ❌ 一律 `limit exceeded` | ✅ 仅最近一百多块 | 能用，但收不到经 CLPositionManager 建的池子 |
| `https://bsc-mainnet.public.blastapi.io` | ✅ | ❌ 被限流 | ✅ | 同上 |
| `https://rpc-bsc.48.club` | ✅ | ⚠️ 慢，最多 5000 块 | ❌ 只能查最新 | 链头落后几十块，不推荐 |
| `bsc.drpc.org` / `1rpc.io/bnb` / `bsc.meowrpc.com` | 实测被限流 | | | 不推荐 |
| `rpc.ankr.com/bsc` / BlockPI | 需要注册（免费）Key | | | 有 Key 后可作备用 |
| `binance.llamarpc.com` / omniatech | 连不上 | | | — |

部署后发 `/status` 看「nonce 省流」和「Initialize 事件扫描」两行是否都是 ✅。

## 项目结构

```
bot.js            入口：浏览器 API 轮询、游标、Telegram 推送、命令、持久化
src/core.js       纯函数：ABI/选择器、poolId 计算、价格换算、URL/按钮、格式化（有单元测试）
test/core.test.js core.js 的单元测试（vitest）
railway.json      Railway 部署配置
```

## 告警样式

正式推送主打「Binance Alpha 上线前信号」，只展示用户第一眼需要的：币对、状态、价格、**代币合约地址**、
开始时间、PoolId（精简）、区块、Tx + 按钮。代币合约直接放在正文里（`<code>` 可一键复制）。
不再显示手续费 / From / Hooks / PoolManager / Parameters / sqrtPriceX96 等技术字段。

- **币对方向**：固定写成「代币 / 计价币」，和 PancakeSwap 池子页一致（`0.075 USDT = 1 STRN` → `1 STRN ≈ 0.075 USDT`）。
  计价币优先级：USDT / USDC / BUSD / FDUSD / USD1 > WBNB / BNB。链上 token0 是按地址大小排的，USDT 地址小，
  常常是 token0，所以不能直接按 token0 / token1 展示。
- **价格精度**：按 6 位有效数字，去掉末尾 0，不用科学计数法：`0.075`、`13.3333`、`0.0000015`、`666,667`。
  （旧版反向价格固定 2 位小数，0.075 会显示成 0.08。）

`initializePool`：

```
🚨 Binance Alpha代币 上线前信号｜NEX / USDT
🟢 状态：Alpha 流动性池已初始化
💰 初始价格
1 NEX ≈ 0.0000015 USDT
1 USDT ≈ 666,667 NEX
🪙 NEX 合约：0x365DE036A1F7dcCb621530d517133521debB2013
💵 USDT 合约：0x55d398326f99059fF775485246999027B3197955
⏰ 开始时间：2026/05/20 22:00 北京 (UTC+8)
🧩 PoolId：0xae74941d...8ec41abd
📦 区块：99031467
🔎 Tx：0x6b5b...d830
👥 加入小C聊天群 获取最新币安Alpha消息
[🥞 Alpha 池子] [🔎 BscScan Tx]
```

`addPoolOwners`（会回复到上面那条初始化消息）：

```
🧩 Binance Alpha 上线前信号更新｜NEX / USDT
🟢 状态：管理员配置完成
↳ 关联池子：0xae74941d...8ec41abd
进度：
✅ 1/2 池子初始化完成
✅ 2/2 管理员配置完成
📌 结论：
NEX 的 Alpha 池子已经初始化，并完成池子管理员配置。
这通常属于 Binance Alpha / Alpha Earn 池子开放前的链上准备动作。
👤 新增管理员：
0xB62Abc6D40DDF8127a319c8B987a0017aAe18756
📦 区块：99033404
🔎 Tx：0x5db3...5456
👥 加入小C聊天群 获取最新币安Alpha消息
[🥞 Alpha 池子] [🔎 BscScan Tx]
[👤 Owner] [🧩 Hook 合约]
```
