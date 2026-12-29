/**
 * 直连 LLM API 验证脚本（绕过 Worker 代码）。
 *
 * 用法（在 worker/ 目录下）：
 *   node scripts/test-llm.mjs
 *
 * 行为：
 *   1. 从 .dev.vars 读 OPENAI_API_KEY；从 wrangler.toml 读 LLM_MODEL / OPENAI_BASE_URL
 *   2. 测试两种模式：non-stream（一次性 JSON）+ stream（SSE）
 *   3. 流式额外报告 TTFT（time-to-first-token）
 *   4. 不写文件、不污染 KV，**纯诊断**
 */

import { readFileSync } from "node:fs";

function parseKV(text) {
  const obj = {};
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const eq = s.indexOf("=");
    if (eq < 0) continue;
    const k = s.slice(0, eq).trim();
    const v = s.slice(eq + 1).trim();
    obj[k] = v;
  }
  return obj;
}

function parseTomlVars(text) {
  // 粗略解析 [vars] 段：抓 key = "value" 形式，允许行尾有 # 注释
  const obj = {};
  let inVars = false;
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (s.startsWith("[") && s.endsWith("]")) {
      inVars = s === "[vars]";
      continue;
    }
    if (!inVars || !s || s.startsWith("#")) continue;
    // ★ 不要 $ 锚点：wrangler.toml 每行后面都带 # 注释，会让默认匹配失败
    const m = s.match(/^([A-Z_][A-Z0-9_]*)\s*=\s*"([^"]*)"/);
    if (m) obj[m[1]] = m[2];
  }
  return obj;
}

const secret = parseKV(readFileSync(".dev.vars", "utf8"));
const tomlVars = parseTomlVars(readFileSync("wrangler.toml", "utf8"));

const apiKey = secret.OPENAI_API_KEY;
const baseUrl = tomlVars.OPENAI_BASE_URL || "https://opencode.ai/inference/go/openai";
const model = tomlVars.LLM_MODEL || "deepseek-v4.1-flash";
const url = `${baseUrl.replace(/\/$/, "")}/v1/chat/completions`;

if (!apiKey) {
  console.error("✗ 缺少 OPENAI_API_KEY（在 .dev.vars 里）");
  process.exit(1);
}

console.log(`URL:   ${url}`);
console.log(`Model: ${model}`);
console.log(`Key:   ${apiKey.slice(0, 8)}…`);
console.log("");

async function runTest(label, body) {
  const t0 = Date.now();
  let resp;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": process.env.LLM_USER_AGENT || "ai-docs-assistant-test/0.1",
        "x-opencode-session": process.env.OPENCODE_SESSION_ID || "ai-docs-assistant-test",
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    console.log(`[${label}] ✗ fetch failed in ${Date.now() - t0}ms: ${e.message}\n`);
    return;
  }
  const elapsed = Date.now() - t0;
  console.log(`[${label}] HTTP ${resp.status} in ${elapsed}ms headers done`);

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    console.log(`  body: ${errText.slice(0, 400)}\n`);
    return;
  }

  if (body.stream) {
    // 流式：抓首个有 content 的 chunk 的 TTFT
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let firstContent = "";
    let ttftMs = -1;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (ttftMs < 0) ttftMs = Date.now() - t0;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") {
          console.log(`[${label}] [DONE] after total ${Date.now() - t0}ms`);
          console.log(`[${label}] first content: "${firstContent.slice(0, 120)}"\n`);
          return;
        }
        try {
          const json = JSON.parse(payload);
          const content = json?.choices?.[0]?.delta?.content ?? "";
          if (content && !firstContent) firstContent = content;
        } catch {}
      }
    }
    console.log(`[${label}] TTFT=${ttftMs}ms first content: "${firstContent.slice(0, 120)}"\n`);
  } else {
    const data = await resp.json().catch(() => null);
    const content = data?.choices?.[0]?.message?.content ?? "";
    const usage = data?.usage ?? {};
    console.log(`  content: "${content.slice(0, 200)}"`);
    console.log(`  usage:   prompt=${usage.prompt_tokens ?? "?"} completion=${usage.completion_tokens ?? "?"} total=${usage.total_tokens ?? "?"}\n`);
  }
}

console.log("─── Test 1: non-stream ───");
await runTest("non-stream", {
  model,
  messages: [{ role: "user", content: "用一句话回复'你好'" }],
  stream: false,
  max_tokens: 100,
});

console.log("─── Test 2: stream ───");
await runTest("stream", {
  model,
  messages: [{ role: "user", content: "用一句话回复'你好'" }],
  stream: true,
  max_tokens: 100,
});

// ★ Test 3：模拟 worker 真实场景 —— ~1000 字符 system prompt + 检索 context
const bigSystem = "你是文档站 AI 助手，下方的资料是**参考资料**。\n\n" +
  "资料来源分两类：\n- [站内]\n- [参考外站]\n\n" +
  "重复填充内容：".repeat(15);  // ≈900 chars

const bigDoc =
  "1. [站内] 如何在 Cloudflare Workers 上部署 RAG 系统\n" +
  "   URL: https://docs.example.com/guide/cloudflare-rag-deployment\n" +
  "   摘要：本文详细介绍从零搭建一个生产可用的 RAG 系统，包括 Vectorize 检索、Workers AI embedding、流式响应、内容安全等多方面考量。\n" +
  "   " + "（文档正文 fill ".repeat(40) + "）".trim();

console.log("─── Test 3: stream + 大 system prompt（≈1KB）+ 单 chunk 资料 ───");
await runTest("stream-bigctx", {
  model,
  messages: [
    { role: "system", content: bigSystem + "\n\n检索到的相关资料：\n\n" + bigDoc },
    { role: "user", content: "用一句话回复'你好'" },
  ],
  stream: true,
  max_tokens: 100,
});

console.log("─── 完成 ───");
