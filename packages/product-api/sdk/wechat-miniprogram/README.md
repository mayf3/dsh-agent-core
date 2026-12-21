# Agent Core 微信小程序接入指南（公共底座能力）

`@agent-core/product-api` 已原生支持将 `wechat_miniprogram` 作为独立产品端面（与 `mobile` 绑定隔离，互不干扰），并提供 AppID 白名单校验与零依赖小程序 SDK。

## 1. 底座配置开启小程序端面

在 Cordis / bundle 的 `product-api` 配置中开启 `allowedChannels` 与 `wechatAppIds`：

```yaml
product-api:
  enabled: true
  channel: mobile
  allowedChannels:
    - mobile
    - wechat_miniprogram
  wechatAppIds:
    - wx0123456789abcdef
```

- 不配置 `allowedChannels` / `wechatAppIds` 时，行为与原有 Gate 1 单端面（`mobile`）100% 一致。
- 开启后，来自小程序的请求会绑定到 `wechat_miniprogram:<surfaceId>`，与手机 App 的 `mobile:<surfaceId>` 独立会话与书签隔离。
- 配置 `wechatAppIds` 后，底座会校验微信自动携带的 `Referer: https://servicewechat.com/<appid>/<version>/page-frame.html`，同时拒绝携带浏览器 `Origin` 或 `Sec-Fetch-*` 头的伪造请求。

## 2. 小程序端复用 SDK

直接将 `sdk/wechat-miniprogram/agent-core-client.js` 复制到任意小程序的 `utils/` 目录：

```js
const { AgentCoreMiniProgramClient } = require('./utils/agent-core-client')

const core = new AgentCoreMiniProgramClient({
  baseUrl: 'https://your-gateway.example.com',
})

const { agents } = await core.listAgents()
await core.switchAgent(agents[0].id)
const { reply } = await core.sendMessage('你好')
```
