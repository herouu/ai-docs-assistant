<!--
  Teek 主题接入示例：把 AiChat 放到 layout-bottom 插槽。
  widget/ 目录可放在宿主项目的 theme/components 下，或通过 submodule/包引用。
-->
<script setup lang="ts" name="TeekLayoutProvider">
import Teek from "vitepress-theme-teek";
import AiChat from "../../widget/AiChat.vue";
import { aiConfig } from "./ai-config";
</script>

<template>
  <Teek.Layout>
    <template #layout-bottom>
      <AiChat v-bind="aiConfig" />
    </template>
  </Teek.Layout>
</template>
