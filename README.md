# @luckylillia-dev/plugin-feishu-protocol

飞书 / Lark 开放平台协议插件：通过官方**长连接（WebSocket）**接入飞书（中国大陆 `open.feishu.cn`）或 Lark（国际版 `open.larksuite.com`）企业自建应用机器人，无需公网 IP 或反向代理，零运行时第三方依赖。

## 功能特性

- **双域名支持**：一键切换飞书国内版（`open.feishu.cn`）与 Lark 国际版（`open.larksuite.com`），也支持自定义接口域名。
- **官方长连接接收**：内置轻量 `pbbp2` Protobuf 帧编解码与分片重组、心跳保活、3 秒内快速 ACK、指数退避重连，自动接入内置「代理」插件。
- **完整 Satori 映射**：
  - 单聊（`p2p` -> `private:<chat_id>` / `open_id`）与群聊（`group`）
  - 文本、富文本（`post`）、图片、文件、语音、视频、互动卡片（Card JSON 2.0 / Markdown / 按钮）
  - `@` 提及（自动解析 `@_user_1` 占位符并识别 `@机器人`）与引用回复（`<quote/>`）
  - 消息撤回、编辑（文本/富文本 `PUT`、卡片 `PATCH`）、历史消息、表情回复（Reaction）
  - 群组与群成员信息查询、进退群事件、卡片按钮点击（`interaction/button` 及指令按钮）
- **本地媒体缓存**：入站媒体通过开放平台资源接口下载到本地，向插件提供 `file://` 地址，绝不暴露 `tenant_access_token`。
- **原生 API 透传**：`bot.internal` 提供带类型的飞书开放平台 REST 调用能力。

## 配置步骤

1. 前往 [飞书开放平台](https://open.feishu.cn/app) 或 [Lark Developer Console](https://open.larksuite.com/app) 创建「企业自建应用」（个人也可免费创建测试团队）。
2. 在「应用能力」中开启**机器人**能力。
3. 在「权限管理」中开通所需权限，常用权限包括：
   - `im:message` / `im:message:send_as_bot`（收发消息）
   - `im:message.p2p_msg:readonly`（接收单聊消息）
   - `im:message.group_at_msg:readonly`（接收群内 @机器人 消息）或 `im:message.group_msg`（接收群内全部消息）
   - `im:resource`（上传与下载图片、文件等媒体资源）
   - `im:chat:readonly` / `im:message.reactions:read` / `im:message.reactions:write_only`（群信息与表情回复，按需）
   - `contact:user.base:readonly`（查询用户基本信息，按需）
4. 在本插件设置页填入 **App ID** 与 **App Secret** 并保存，等待插件显示「在线」。
5. **先保持本插件在线运行**，再到开放平台「事件与回调」→「事件配置」中选择**使用长连接接收事件**并保存（卡片交互同理在「回调配置」中选择长连接），订阅 `im.message.receive_v1`、`card.action.trigger` 等所需事件。
6. 发布应用版本使权限和事件订阅生效。

## License

GPL-2.0
