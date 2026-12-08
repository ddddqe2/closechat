# CloseChat

自部署文字私聊服务：TypeScript 全栈、pnpm workspace、Fluent UI React 前端、Koa2 HTTP、独立 WebSocket 推送、MySQL 持久化、Redis 限速与在线状态。

一个只给亲近朋友用的小型端到端加密聊天站，只留给彼此信任愿意和我好好说话的人

不待见我的人也不会用我的东西（压扁）

<p align="center">
  <img src="assets/shot.png" alt="CloseChat" />
</p>

## 目录

```text
closechat/
  packages/
    shared/     协议、加密（AES-256-IGE、MTProto 2.0 封包）、资料与隐私投影、管理端契约、浏览器加密
    api-server/ 聊天 Koa 入口、注册/登录/会话、设备握手、社交与资料、结构真源与 db 命令
                admin/ 独立管理进程：根初始化、MFA、授权、邀请码、审计
    ws-server/  实时推送网关（认证、ACK、幂等、离线队列、在线租约、好友事件）
    frontend/   Fluent UI 客户端（登录、注册、资料向导、消息、好友、设置）与独立管理端 dist-admin
  docs/         设计与运维文档
  _audit/       协作纪律、前端判据与决策记录
  scripts/      建库脚本、密钥生成、工作区校验
  tests/        S0 跨包测试
  dev/          离线 UI 原型
```

## 快速开始

```powershell
pnpm install
pnpm run dev            # 两个端口：聊天 17880 · 管理 17883（各自含页面、API 与热更新）
pnpm run check          # 工作区校验 + 测试（无需数据库）
```

数据库、密钥、结构同步与两个服务入口见 [docs/05](docs/operations/05-数据库结构与运维.md)、
[docs/03](docs/operations/03-PowerShell与CI.md) 与 [docs/06 管理面板](docs/operations/06-管理面板.md)。

## 现状

- 已完成：邀请码注册、Argon2id 登录与 HttpOnly 刷新 cookie、设备 DH 握手与 auth_key、AES-256-IGE 封包、
  WS 投递/幂等/离线队列/在线租约、好友申请接受拒绝删除重加、会话摘要与倒序分页、可见已读、
  独立管理端（bootstrap、TOTP、权限矩阵、动作票据、审计投递）。
- 开发栈已核对：开发态与生产态同为两个端口，页面由同一进程内的 Vite 提供（聊天 113 ms、
  管理 127 ms 生效且不整页重载），后端改动约 3.4 s 重启，单进程崩溃被隔离；
  用 `node _bin/verify-dev.mjs --with-dev --full` 复跑，见 [docs/03](docs/operations/03-PowerShell与CI.md#开发栈验收)。
- 图片、图文、引用和撤回沿用设备加密消息链路。对象存储与本地降级见 [媒体存储](docs/media/storage.md)，验证状态见 [交接](STATUS.md)。
- 后续能力包括 Secret Chat/E2EE、群聊、通用文件附件、编辑、设备管理界面和密钥轮换。
