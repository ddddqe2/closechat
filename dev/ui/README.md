# CloseChat UI 原型

```powershell
Start-Process ./dev/ui/chat.html
```

从工作区根目录执行。这是一个独立静态页：不构建、不连接服务端、不读取真实账号，全部数据是页面内的合成夹具。

## 切换什么

- **视图**：聊天、好友、资料引导。三者在正式实现里是不同路由，原型用同一切换条并列比较。
- **状态**：默认、空、加载、失败、断线、非好友、长文本。断线时消息列表顶栏出现“已断开，点击重连”，聊天页顶栏显示的是对方在线状态，不是连接状态。
- **宽度**：320、600、960。320 下侧栏隐藏、按钮不拆行、气泡换行不横向滚动。
- **主题**：浅色与深色，对应正式实现的 Fluent tokens。

## 与正式实现的对应

| 原型里的东西 | 正式实现 |
| --- | --- |
| 会话行、未读、非好友标记 | `GET /api/v1/conversations` 与 `conversation.update`，数据在 `conversationsStore` |
| 聊天顶栏与在线三态 | `ConversationState.presence` 与 `presence.update` |
| 日期分隔、气泡时间、发送中/失败重试 | `message.new`、`message.ack`、8 秒确认超时、同 `client_msg_id` 重试 |
| 气泡两侧头像（点开资料） | `AvatarView` + `ProfileDialog`，数据来自 `GET /api/v1/profiles/by-name/:username` |
| 窄屏独立聊天页 | 路由 `/chat/:id`：隐藏会话列表与侧栏，单页全宽，返回回到 `/messages` |
| 个人主页 | 路由 `/:username`（保留名走 `/profiles/:username`），字段由服务端可见性投影决定 |
| 断线与重连按钮 | `socketStore` 状态机；重连后 `sync.request` 补偿 |
| “加载更早”与“没有更多” | `GET /conversations/:id/messages?before_seq=` 分页 |
| 好友行、待处理请求、接受/拒绝 | `GET /api/v1/friends`、`/friends/requests`、`/friends/accept|reject` |
| 资料引导三步 | `/welcome` 路由与 `api.updateProfile` |

## 本轮同步的差异

- 气泡结构改为 `头像 + （气泡 + 时间）` 两列：自己一侧头像在右，对方在左，时间始终在气泡下方，不再跑到气泡左侧。
- 窄屏聊天不再与列表同屏，进入 `/chat/:id` 的工作由正式路由承担；原型只模拟单页布局。
- 个人主页与资料弹窗共用同一份可见性投影，删除好友收进「更多」菜单，在线状态紧跟用户名。

## 纪律

- 正式组件是唯一实现；原型只用于在动手前定版式和状态。改动自定义版式、状态机或动效时，原型与正式组件同轮更新，差异写在本页。
- 原型不是正式页面，原型截图也不能当验收证据；验收必须在真实浏览器里走完注册→登录→资料→加好友→互发→删好友→重加。
- 页面不连服务端是刻意设计：它验证的是布局与状态表达，不是业务准入。
