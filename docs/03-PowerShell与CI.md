# 03 PowerShell 与 CI

## 当前可执行命令

Node 24、已安装的 pnpm 10.x。CI 固定 10.24.0；本地不为匹配 CI 小版本自动下载 pnpm。工作区根目录执行：

```powershell
Set-Location 'D:\my213\closechat'
pnpm install --frozen-lockfile
pnpm --filter @closechat/api-server run typecheck
pnpm run check
pnpm run check:local
```

已有锁定依赖时跳过安装。类型检查和 check 覆盖身份规则、注册事务与凭据校验，check:local 校验本地开发配置。检查不连接服务，不生成编译产物，不输出凭据。check 直接调用 Node，不再嵌套调用 pnpm。项目的 [.npmrc](../.npmrc) 为国内开发默认配置 npm 镜像，依赖下载限制重试与单次请求超时；可用 npm_config_registry 覆盖，CI 使用官方 registry。若终端仍在打印项目脚本标题前停住，用 Get-Command pnpm 确认命令实际来自哪里；Corepack 或终端代理在读取项目配置前的下载行为不受 .npmrc 控制。Redis 地址尚待维护者确认，密钥与审计连接尚未配置。

独立 MySQL 集成命令为 `pnpm run test:integration`。它要求显式提供 `CLOSECHAT_TEST_DATABASE_URL` 与 `CLOSECHAT_TEST_AUDIT_DATABASE_URL`，分别指向 `127.0.0.1` 上一次性的 `closechat_test` 与 `closechat_audit_test`。缺少任一地址即失败，测试不会加载开发环境配置。CI 提供两个临时 MySQL 8.4 实例，覆核重复迁移、保留已有测试邀请码、并发扣减、凭据校验和双库隔离。

## 服务开发与构建命令契约

以下命令在对应包实现、依赖及脚本接入后启用。本轮尚不能启动服务，也未注册空壳脚本。

```powershell
pnpm install --frozen-lockfile
pnpm run dev
pnpm --filter @closechat/api-server dev
pnpm --filter @closechat/ws-server dev
pnpm --filter @closechat/frontend dev
pnpm --filter @closechat/shared typecheck
pnpm --filter @closechat/frontend typecheck
pnpm --filter @closechat/api-server typecheck
pnpm --filter @closechat/ws-server typecheck
pnpm run build
```

开发端口建议 17880（前端）、17881（API）、17882（WS）、17883（管理），由环境变量控制。根 dev 负责统一调试编排，代理把 API 与 WS 接入同一聊天 origin；各包 dev 供独立调试。管理页面由独立入口服务。生产端口与域名按部署环境配置。不要终止占用端口的其他进程。

## CI 与发布

当前 workflow 安装锁定依赖，执行 API 类型检查、注册事务替身测试、资料测试和迁移静态检查。其余包的类型检查、构建和测试入口随真实实现接入。CI 每包独立 job，shared 构建产物作为其余三个 job 的明确依赖，安装使用 frozen lockfile。集成测试使用隔离 MySQL/Redis 及临时密钥，并覆盖失败与恢复。发布 job 依赖四包验证、集成和安全测试通过，检查 tar 真实内容、依赖边界、安装及启动，禁止包含 .env、密钥、业务数据和审计内容。发布目标为 npm 命令入口及 Linux 可部署 tar，版本与发布由维护者决定。正式一行安装命令在包名确认及空机安装通过后公布。
