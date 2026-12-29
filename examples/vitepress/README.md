# VitePress 接入示例

- `ai-config.ts`：建议的站点级配置（`AiAssistantConfig`）。
- `TeekLayoutProvider.vue`：在 `vitepress-theme-teek` 布局中把 `<AiChat v-bind="aiConfig" />` 挂到 `#layout-bottom` 插槽。

普通 VitePress 默认主题接入方式见 [`../../widget/README.md`](../../widget/README.md)。

如果使用 git submodule 引用本仓库，可在宿主项目根目录执行：

```sh
git submodule add <本仓库地址> packages/ai-docs-assistant
```

然后：

- 前端 import `packages/ai-docs-assistant/widget/AiChat.vue`
- 索引脚本使用根目录 `tsx packages/ai-docs-assistant/scripts/build-embeddings.ts`
- Worker 可继续使用本仓库 `worker/wrangler.toml` 部署，或把宿主项目的 `wrangler.toml` 中 `main` 指向 submodule 的 `worker/src/index.ts`
