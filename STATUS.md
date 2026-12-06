# 当前交接

最新一轮写在最前，往下是更早的轮次，判据以最新一轮的证据为准。

## 2026-12-06 公钥改为运行时下发，不再编译进前端

之前把 `VITE_CLOSECHAT_SERVER_RSA_KEY_DER` 打进产物，等于要求每个部署者生成自己的密钥后重新编译客户端——对开源自部署项目是死路。现在：

- `GET /api/v1/auth/handshake` 同时返回 `fingerprint` 与 `public_key`（SPKI DER base64），客户端运行时导入。
- 浏览器首次连接记录指纹（`closechat.server-fingerprint`），之后指纹变化即中止连接并提示清除记录；`evaluateFingerprint()` 覆盖 first/match/changed。
- `init-secrets.mjs` 不再写 `VITE_CLOSECHAT_SERVER_RSA_KEY_DER`，会删除旧键。
- 私钥、`MESSAGE_KEY`、`KEK_KEY`、`JWT`、`ADMIN_SECRET` 始终只在服务器。

代价说明：信任来自首次使用记录与设置里可核对的指纹，而不是编译期预置；这是开源自部署项目里唯一不强制重建客户端的做法。

## 2026-12-06 密钥路径不再从别的机器带过来

Ubuntu 上启动报 `ENOENT D:\my213\closechat\.local\keys\server-rsa.pem`：`secrets:init` 在 Windows 上把绝对路径写进了 `secrets.env`，整目录复制到服务器后路径原样跟过去。

现在 `signingKeyFile()` 统一解析：相对路径以仓库根为基准；绝对路径存在才用，不存在回退到本机 `.local/keys/server-rsa.pem`；两者都没有才报错并给出生成命令。`secrets:init` 写入的也改成相对路径 `.local/keys/server-rsa.pem`。`tests/s0/local-paths.test.ts` 3 项通过。

## 2026-12-06 数据库 TLS 改为显式选择加一行警告

`CLOSECHAT_DB_MYSQL_TLS=off` 之前在生产或公网地址上直接拒绝启动，等于把运维的明确配置挡在门外。现在只在回环之外发现 `off` 时打印一行 `[warn] 数据库连接不校验 TLS`（含目标与生效环境），其余照常启动；`CLOSECHAT_DB_MYSQL_TLS` 留空且无 CA 仍视为配置缺失并明确报错，避免"以为开了校验其实没开"。`tests/s0/database-tls.test.ts` 8 项通过。

## 2026-12-06 个人主页、资料卡、气泡与移动端聊天

- 新增 `GET /api/v1/profiles/by-name/:username`：返回关系态与按可见性裁剪的资料；匿名可读公开主页，`?view=card` 只对好友放宽基础身份。头像按 data URL 字符串返回，修正了原先把结构化对象直接交给前端的错误。
- 新增 [个人主页](packages/frontend/src/pages/profile.tsx)：`/:username` 路由（保留名走 `/profiles/:username`），未登录先登录再回跳；主页与资料弹窗共用同一组件，删除好友收进「更多」菜单，在线状态紧跟用户名。
- 资料弹窗按 `open` 状态挂载、在 `onExited` 后才卸载，退场动画不再被立即卸载吃掉。
- 聊天页气泡改为「头像 + 气泡/时间」两列：自己一侧头像在右，时间固定在气泡下方；点任意头像打开资料卡。
- 窄屏新增 `/chat/:id` 单页聊天：挂载为 `position:fixed; inset:0` 的覆盖层，带自己的顶栏与输入区，外壳保持原样挂在下面。这样切页动画里上一个页面几何不变，只是被盖住；返回回到 `/messages`。
- 消息列表头像改为可点按钮，直接打开资料卡，不再依赖进入会话后再看。
- 发送链路修正 `message.send` 的 `msgId` 随机位掩码溢出（`Math.random()*0xffff_fffc` 可能超过 2^32，产生负 bigint 被服务端拒绝），并让加密失败立即标失败而不是等 8 秒超时。

实测：`node scripts/check-workspace.ts` 通过；crypto/profile/policy/listener/protocol/presence 共 41 项通过；前端与 api-server 的 `tsc` 均 0 错误；真实浏览器量取主页 390px 与 1440px 均 `overflowX=0`。

未验证：登录态下的聊天页与资料卡（需要账号会话），以及删除好友后的非好友态。

历史分页修正：`resolveHistoryQuery` 统一判定——无游标取最新一页（倒序），`after_seq` 才是唯一正序的补偿读法；内存仓储与 MySQL 适配器返回形状对齐（同为页内升序）。`tests/s0/history.test.ts` 用 120 条消息锁定首屏是 71–120、上一页是 21–70。

已知缺口：消息列表一次性拉取，服务端上限 200 条，没有分页参数；消息历史有分页。

## 2026-12-06 CI 改造与三平台归档

- `.github/workflows/ci.yml` 按包分闸门（shared / api-server / ws-server / frontend），frontend 做双入口构建并上传产物，
  integration 带 MySQL 与 Redis 服务，`package` 在 ubuntu / windows / macOS 三个 runner 上各出一份归档并校验入口。
- `scripts/package.mjs` + `pnpm run package`：构建前端 → 组装 `release/closechat-<版本>-<平台>` → 归档；
  linux/macos 出 `.tar.gz`，windows 出 `.zip`。本机已实跑两种归档（624 KB / 659 KB），内含
  `start.sh`、`start.command`、`start.cmd` 与 `admin.sh`、`admin.cmd`。
- 归档不再套一层同版本目录：条目直接是 `start.sh`、`packages/` 等，解压即部署；`node_modules`：`argon2`、`sharp` 是原生模块，按平台编译，首次启动在目标机安装。

## 2026-12-06 登录被拒：设备主键把浏览器锁给一个账号

`devices` 的主键是 `device_id` 单列（`SHOW INDEX` 已确认），`ensureDevice` 在换账号时 `INSERT IGNORE`
被主键冲突吞掉，复查为空后按"口令错误"回 401。库里只有 qzxstudio 与 kanadex 两条设备记录，与"本机能登、
别的设备登不上我的账号"完全吻合。

已改：前端设备标识按账号存放（`closechat.device.<用户名>`）；登录缺字段返回 400 `invalid_login_request`，
`invalid_credentials` 只表示凭据不符。

待维护者决定：把 `devices` 主键改为 `(account_id, device_id)`（改主键的 DDL，未擅自执行）。

## 2026-12-06 局域网访问：安全上下文这一层

登录在局域网地址上报 `crypto.randomUUID is not a function`，补齐之后报 `WebCrypto is unavailable`。浏览器只在
安全上下文暴露 Web Crypto，`http://192.168.1.25` 不是，`http://localhost` 是；握手与消息加密都依赖它。

本轮只改了一处：`packages/frontend/src/platform-crypto.ts` 的 `randomUuid()` 在没有 `crypto.randomUUID` 时用
`getRandomValues` 生成 v4。**自签名证书与 HTTPS 监听是我自作主张加的，已全部撤回**（证书、脚本、TLS 分支、
env 键与文档段落），当前两个监听仍是明文 HTTP。

现状：`http://127.0.0.1:17880/health/live` 与 `http://192.168.1.25:17880/health/live` 均为 200。
局域网地址登录会在握手处停在 WebCrypto 不可用，采用哪种接入形态由维护者决定。

## 2026-12-06 局域网可达性、双栈与地址判定

现象：`.env` 写 `CLOSECHAT_HOST=0.0.0.0`，本机能打开局域网地址，其他设备一律超时。

实测结论：监听一直是通的，交出去的是**虚拟网卡地址**。`172.28.64.1`（Hyper-V 默认交换机）在本机能打开，
从另一台机器超时；启动日志按网卡枚举顺序打印，它正好排第一。

| 判据 | 结果 |
| --- | --- |
| 从 192.168.1.185 执行 `curl http://192.168.1.25:17880/health/live` 与 `/` | 200 / 200 |
| 从 192.168.1.185 执行同一请求到 `172.28.64.1`、`192.168.133.1`、`192.168.23.1`、`28.0.0.1` | 000（超时） |
| 本机 `netstat -ano` | `0.0.0.0:17880`、`0.0.0.0:17883` LISTENING |
| `node scripts/dev.mjs --dry-run` | 首行 `其他设备 → http://192.168.1.25:17880/ · 网卡=WLAN 4` |
| 双栈探针：`::` 监听临时端口 | `127.0.0.1` 200、`[::1]` 200 |
| `tests/s0/listener.test.ts` | 8 项通过 |
| `tsc -p packages/api-server` | 0 错误 |

代码处置（详细见 [_audit/coding-log/2026-12-06-局域网访问与自以为是](_audit/coding-log/2026-12-06-局域网访问与自以为是/00-README.md)）：

- 新增 `packages/api-server/src/listener.ts`，绑定校验、IPv6 方括号、开发态 origin、网卡分类与启动地址行只有这一份实现，
  聊天、管理两个入口与 `scripts/dev.mjs` 共用。
- 地址行分三类：`其他设备 →`（真实网卡，带网卡名）、`本机 →`、`仅本机可达（其他设备连不上）`。最后一类不给 URL。
- 修好 `CLOSECHAT_HOST=::`：原来回环判断只认 `::1`，`::` 拼出 `http://:::17880` 让 `new URL` 直接抛错。
  现在 `::` 走双栈，同时服务 IPv4 与 IPv6。
- 编排脚本改为探测绑定的地址：绑单一网卡地址时，原来固定探 `127.0.0.1` 会把自己的服务判成没起来；
  `netstat` 去掉 `-p tcp`，否则 `::` 监听（TCPv6）查不到 PID。

未验证：完整栈以 `::` 启动（要重启维护者正在用的服务，未擅自起停）；真实浏览器从另一台设备的走查，留给人工闸门。

## 本轮结论（配置收敛与前置文档）

1. **两个端口**：开发态与生产态同一套拓扑。聊天 `17880` 与管理 `17883` 各自同时提供页面、API 与（开发态）热更新，没有第二个页面地址，也没有只有 API 的裸端口。
2. **配置只剩真用得上的**：`.env.example` 收敛为运行时、管理端、MySQL、Redis 四个区段；删除方言矩阵、schema 账号、CA 文件、打包路径与占位域名。客户端产物路径由代码从安装位置推导。
3. **升级自动补齐**：启动时把模板里本地从未出现过的键按区段追加到 `.env`，既有行一个字不改；本机 `.env` 干跑结果为"无需补齐"。
4. **前置文档补齐**：新增 [总纲与红线](_audit/00-总纲与红线.md)、[数据库与结构真源](_audit/07-数据库与结构真源.md)、[代码质量与注释规范](_audit/08-代码质量与注释规范.md)、[文档表达与改写纪律](_audit/09-文档表达与改写纪律.md)、[构建进程与 Windows 纪律](_audit/10-构建进程与Windows纪律.md)，管理面板展示规范并入前端纪律。

## 本轮追加：允许公网绑定

- 两个监听不再强制回环：`CLOSECHAT_HOST` / `CLOSECHAT_ADMIN_HOST` 可写 `0.0.0.0`、`::` 或具体网卡地址，
  只校验"是个可绑定的地址"。绑定非回环时打印一条 `[warn]`，说明明文 HTTP 只应出现在内网或 TLS 代理之后。
- 开发态 WS 升级的来源判定改为"与请求 Host 同源即可"：绑定 0.0.0.0 时浏览器用的是网卡地址或域名，
  不再因为和监听地址字面不同而 403；生产仍要求与 `CLOSECHAT_PUBLIC_URL` 完全一致。
- 实测：`172.28.64.1` 与 `127.0.0.1` 两个地址的 `/health/live`、`/login` 都是 200，
  `/ws` 升级都是 101；98 项测试与 tsc 全过。

## 本轮追加：掉登录、用户名规则与默认可见性

- **掉登录**：刷新令牌是一次性的，同一令牌第二次出现（两个标签页、重复 boot、请求重试）被判为重放，整族会话被撤销；
  客户端又把任何刷新失败（含服务重启）当成过期。现在服务端给 60 秒宽限重放窗口，客户端刷新单飞、
  boot 幂等、只对 400/401 结束会话，其余重试。
- **用户名**：GitHub 规则，1–39 位字母数字与单个连字符，保留大小写；唯一性大小写不敏感（应用层 + 命名锁）；
  改名走 `PATCH /api/v1/me/profile` 的 `username` 字段，Redis 每天 3 次，响应带 `username_changes_remaining`。
- **默认可见性**：主页、昵称、简介、加入时间公开，可被搜索，好友可见在线状态；注册写入时显式指定（不改列默认值）。

## 本轮追加：验证码被拒绝的根因

根管理员创建时报"验证码不正确"，根因是**主机时钟落后 124 秒**（`w32time` 处于 Stopped），
而 TOTP 只接受 ±1 步（约 ±30 秒）。已启动时间服务并校时到 0.1 秒；产品侧改为
"验证失败时报告码属于哪一步、与服务器差多少秒"，并在初始化、绑定、登录三处显示服务器时间与窗口剩余秒数。
详见 [_audit/coding-log/2026-12-06-验证码被拒绝-主机时钟.md](_audit/coding-log/2026-12-06-验证码被拒绝-主机时钟.md)。

管理端登录、绑定、初始化三处的请求级失败统一走 Fluent Toaster（与初始化页同一封装），
字段级错误仍留在字段下方；同一事件只弹一条。真实浏览器核对：登录被拒时出现一条
"登录被拒绝 / 口令或验证码不正确" 的 toast（`_bin/check-admin-entry.mjs`）。

**注意**：管理端当前已是初始化状态（`root.bootstrap` 有成功记录）。若该根口令不是维护者设置的，
按事故文档里的 SQL 重置为未初始化后重新创建。

## 已验证（本轮自动化证据）

| 判据 | 结果 |
| --- | --- |
| 开发栈 14 项契约 | `node _bin/verify-dev.mjs --with-dev --full` 全过：两端口同源、WS 来源 101/403、聊天 HMR 113–116 ms、管理 HMR 127–135 ms（均不整页重载）、后端重启 3.4 s、崩溃隔离与恢复 |
| 模板配置契约 | `tests/s0/workspace.test.ts` 7 项（含自定义端口用例） |
| 无破坏补齐 | 只追加缺失键、注释掉的键算已出现、重复执行不追加 |
| 对本机 `.env` 干跑 | `would add: []` |
| 全量测试 | 95 项通过 |
| 类型检查 | api-server、ws-server、frontend 均 0 错误 |
| 数据库结构 | `db:check` 三角色 `add=0 blockers=0` |

## 仍然有效的能力清单

| 能力 | 证据 |
| --- | --- |
| 工作区与环境契约 | tests/s0/workspace.test.ts |
| 用户名规则、资料投影、头像限制 | tests/s0/profile.test.ts |
| 邀请码事务注册、回滚、凭据核验 | tests/s0/auth.test.ts |
| 注册 HTTP：载荷上限、准入、Redis 失败关闭 | tests/s0/registration.http.test.ts |
| 登录/刷新/退出与 HttpOnly cookie、重放撤销 | tests/s0/session.http.test.ts |
| AES-256-IGE、封包、篡改与方向隔离 | tests/s0/crypto.test.ts |
| DH 握手、浏览器互操作、重放负例 | tests/s0/handshake.test.ts |
| 设备在线租约与账号聚合 | tests/s0/presence.test.ts |
| WS 客户端帧校验 | tests/s0/protocol.test.ts |
| 权限矩阵、口令策略、审计字段白名单 | tests/s0/policy.test.ts |
| TOTP RFC 向量、重放、凭据封装 | tests/s0/mfa.test.ts |
| 管理服务：登录/登记/票据/积压/根初始化 | tests/s0/service.test.ts |
| 管理 HTTP：无会话、无请求头、cookie、退出 | tests/s0/http.test.ts |
| WS 网关：认证、幂等、按设备重封、离线队列、在线、已读 | packages/ws-server/tests/gateway.test.ts |
| 结构真源：三库分离、补列补索引、数据保留 | packages/api-server/tests/schema.test.ts |
| 数据库 TLS 策略：回环、私有网段显式关闭、生产拒绝、CA 优先 | tests/s0/database-tls.test.ts |

## 更换验证器设备

- 旧设备还在：用保存的 32 字符密钥在新验证器里重新添加，服务器不动。
- 设备丢失：在服务器本机执行 `pnpm run admin:reset-mfa -- <用户名> --reason="…" --confirm`，
  清除该账号的 TOTP 凭据、撤销其管理会话并写 `admin.mfa.reset` 审计；随后用口令登录即可绑定新设备。
  预演（不带 `--confirm`）只打印将影响哪个账号，不写数据。
- 说明见 [docs/06](docs/06-管理面板.md#更换或丢失验证器设备)。

## 部署形态

- 业务库只有一个：Ubuntu 生产服务器 `192.168.1.185:7777` 上的 `qzx_croom`（生产库）。
- `CLOSECHAT_DB_LAYOUT=single`：三组表放进这一个库，只配 `CLOSECHAT_DB_MYSQL_*` 一套连接。
- 库在私有网段、无 CA：`CLOSECHAT_DB_MYSQL_TLS=off` 只允许开发环境 + 私有网段。
- 管理端当前 `initialized=false`，初始化令牌在管理进程启动时写入 `.local/admin-bootstrap.txt`。

## 未验证（不得声称可用）

1. **浏览器全链路**：注册→登录→资料→加好友→互发→断线重连→删好友→重加，没有人工点完；深浅主题、320/600/960、键盘焦点未验。
2. **管理端初始化流程**：根管理员初始化、TOTP 绑定、邀请码创建的真实浏览器路径未走通一次。
3. **真实 MySQL 集成测试**：`test:integration` 未在本轮运行。
3a. **`::` 完整栈启动**：只做了临时端口双栈探针，两个服务未以 `::` 起过一次。
3b. **局域网管理端口**：本机 `.env` 的 `CLOSECHAT_ADMIN_HOST=0.0.0.0`，管理端对局域网开放；这是维护者的部署选择，未擅自回收。
4. **故障注入**：ACK 丢失、游标过旧、Redis 中断后的重连补偿未演练。
5. **密钥轮换与 MTProto 回执**：单设备密钥轮换、完整 `dh_gen_ok` 校验向量未实现。
6. **CI 运行记录**：仓库仍无实际运行结果。
7. **`dev:build` 产物模式**：构建与计划已验证，浏览器实测未复跑。

## 下一步单一动作（人工验收闸门）

```powershell
Set-Location 'D:\my213\closechat'
pnpm run dev
```

聊天地址只认日志里 `其他设备 →` 那一行（本机为 <http://192.168.1.25:17880/>）；管理端在本机用 <http://127.0.0.1:17883/admin/>。
用 `.local/admin-bootstrap.txt` 的令牌完成根初始化（强口令 + 验证器）→ 建邀请码 → 注册两个账号 → 加好友 → 互发 → 删好友 → 重加。
首个失败点连同截图与控制台日志位置记录下来再修。

## 复盘

本轮决策见 [_audit/coding-log/2026-12-06-配置收敛与前置文档补齐.md](_audit/coding-log/2026-12-06-配置收敛与前置文档补齐.md)、
[_audit/coding-log/2026-12-06-开发热更新失效与修复.md](_audit/coding-log/2026-12-06-开发热更新失效与修复.md)；
数据库初始化事故的 60 篇检讨见 [_audit/coding-log/2026-12-06-数据库初始化事故](_audit/coding-log/2026-12-06-数据库初始化事故/00-README.md)。