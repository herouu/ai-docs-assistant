# Widget — AiChat 聊天组件

VitePress / Vue 3 浮动聊天面板，对接 Worker 的 `/api/chat` SSE 接口。

## 依赖

宿主项目需提供：`vue`（3.5+）、`vitepress`、`markdown-it`。

## 使用

```vue
<script setup lang="ts">
import AiChat from "../path/to/widget/AiChat.vue";
</script>

<template>
  <AiChat
    endpoint="https://ai-docs-assistant.<你的子域>.workers.dev"
    title="文档 AI 助手"
    welcome="👋 你好！我可以基于站内文档回答问题。"
    storage-key="my-docs-ai-history"
    :suggestions="['如何快速开始？', '支持哪些部署方式？']"
  />
</template>
```

### 在 VitePress 默认主题中

```vue
<!-- docs/.vitepress/theme/Layout.vue -->
<script setup lang="ts">
import DefaultTheme from "vitepress/theme";
import AiChat from "./components/AiChat.vue";
const { Layout } = DefaultTheme;
</script>

<template>
  <Layout>
    <template #layout-bottom>
      <AiChat endpoint="https://ai-docs-assistant.example.workers.dev" />
    </template>
  </Layout>
</template>
```

### 在 Teek 主题中

见 `examples/vitepress/`：在自定义 `TeekLayoutProvider.vue` 的 `#layout-bottom` 插槽中放置 `<AiChat v-bind="aiConfig" />`。

## Props

| Prop | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `endpoint` | `string` | 必填 | Worker 地址（不含 `/api/chat`） |
| `enabled` | `boolean` | `true` | 是否显示入口 |
| `title` | `string` | `"AI 助手"` | 面板标题 |
| `welcome` | `string` | 内置欢迎语 | 空状态欢迎语 |
| `suggestions` | `string[]` | `[]` | 推荐问题列表 |
| `suggestionsHint` | `string` | `"你可以问："` | 推荐问题引导文案 |
| `sourcesTitle` | `string` | `"参考资料"` | 站内来源区块标题 |
| `recommendedTitle` | `string` | `"深入阅读"` | 外部推荐链接标题 |
| `placeholder` | `string` | 内置 | 输入框 placeholder |
| `storageKey` | `string` | `"ai-docs-assistant-history"` | localStorage 历史记录 key |
| `hideOnHome` | `boolean` | `true` | 首页是否隐藏入口 |
| `maxHistory` | `number` | `20` | 前端保留 & 传给后端的最大消息数 |
| `timeoutMs` | `number` | `45000` | 请求 / 流式空闲超时毫秒数（每收到一个 chunk 重置） |
| `toolNames` | `Record<string,string>` | `{}` | 覆盖工具调用显示名（默认 `search_docs`→站内检索、`search_external`→外部推荐、`read_article`→阅读全文） |

## 行为说明

- SSE 事件：`sources`、`recommendedLinks`、`delta`、`tool_call`、`tool_result`、`error`、`end`。
- 回答气泡会展示站内来源（`sources`，带站内/参考外站标签与摘要）与外部推荐链接（`recommendedLinks`）；Agent 模式会显示工具调用进度。SSE 增量通过响应式数组代理更新，流式输出实时渲染。
- `endpoint` 末尾带不带 `/` 都可以（组件会自动规范化）。
- 历史记录自动存 `localStorage`（`storageKey`），读取时会校验数据形状；会话 ID 存 `sessionStorage`（`${storageKey}:session`），发送请求时带 `sessionId`，点击"清空对话"会重置会话 ID。
- 请求超时同时覆盖等待响应头与流式输出空闲：每收到一个 SSE chunk 重置计时器。
- 消息内容用 `markdown-it`（`html: false, breaks: true, linkify: true`）渲染。
- 样式通过 CSS 变量桥接：优先 Teek 的 `--tk-*`，回退到 VitePress 的 `--vp-c-*`，最后内置兜底色；可通过覆盖 `.ai-chat` 上的 `--ai-accent`、`--ai-bg`、`--ai-text`、`--ai-border` 等自定义外观。
- 面板固定右下角（`right: 32px; bottom: 146px`），移动端有适配；如宿主主题的浮动按钮位置不同，可在全局样式中覆盖 `.ai-chat` 定位。

## 样式接入

组件内部 `<style lang="scss" scoped>@use "./ai-chat.scss";</style>`，宿主项目需支持 Sass（Vite / VitePress 安装 `sass` 即可）。无需额外全局导入样式。
