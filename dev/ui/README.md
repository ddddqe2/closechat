# CloseChat UI 原型

```powershell
Start-Process ./dev/ui/chat.html
```

从工作区根目录执行。顶部可切换状态与主题。检查 320、600、960 像素下的长文本、气泡宽度、反馈与输入区。页面使用合成夹具，发送保持禁用，重试和重连只切换预览状态。

| 区域 | 正式数据接入 |
| --- | --- |
| 消息侧栏 | HTTP 会话列表和 conversation.update |
| 历史区 | HTTP 历史、message.new、分页与日期分隔 |
| 失败气泡 | message.ack 超时和相同 client_msg_id 重试 |
| 输入和关系状态 | WS 发送闸门、friend.removed 与重连补偿 |

正式实现待接入。视觉核对和原型同步规则见 [前端质量与原型纪律](../../_audit/03-前端质量与原型纪律.md)。
