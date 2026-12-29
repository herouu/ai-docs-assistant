/**
 * Gate 1 验证：OpenCode Go 的 deepseek 模型是否支持 function calling / tool_calls。
 * 复用 test-llm.mjs 的凭证加载方式（.dev.vars + wrangler.toml）。
 * 纯诊断，不写文件、不污染 KV。
 *
 * 用法（worker/ 目录下）：node scripts/test-toolcalls.mjs
 */
import { readFileSync } from "node:fs";

function parseKV(text) {
  const obj = {};
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const eq = s.indexOf("=");
    if (eq < 0) continue;
    obj[s.slice(0, eq).trim()] = s.slice(eq + 1).trim();
  }
  return obj;
}
function parseTomlVars(text) {
  const obj = {};
  let inVars = false;
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (s.startsWith("[") && s.endsWith("]")) { inVars = s === "[vars]"; continue; }
    if (!inVars || !s || s.startsWith("#")) continue;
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

if (!apiKey) { console.error("✗ 缺少 OPENAI_API_KEY"); process.exit(1); }
console.log(`URL:   ${url}`);
console.log(`Model: ${model}\n`);

const REQUEST_HEADERS = {
  Authorization: `Bearer ${apiKey}`,
  "Content-Type": "application/json",
  "User-Agent": process.env.LLM_USER_AGENT || "ai-docs-assistant-test/0.1",
  "x-opencode-session": process.env.OPENCODE_SESSION_ID || "ai-docs-assistant-test",
};

const TOOLS = [{
  type: "function",
  function: {
    name: "get_weather",
    description: "查询指定城市的当前天气",
    parameters: {
      type: "object",
      properties: { city: { type: "string", description: "城市名" } },
      required: ["city"],
    },
  },
}];

async function runNonStream(forceTool, thinking) {
  console.log(`─── non-stream${forceTool ? " (tool_choice 强制)" : ""}${thinking === false ? " (thinking 关闭)" : ""} ───`);
  const body = {
    model,
    messages: [{ role: "user", content: "北京现在天气怎么样？" }],
    tools: TOOLS,
    stream: false,
    max_tokens: 200,
  };
  if (forceTool) body.tool_choice = { type: "function", function: { name: "get_weather" } };
  if (thinking === false) body.thinking = { type: "disabled" };
  const resp = await fetch(url, {
    method: "POST",
    headers: REQUEST_HEADERS,
    body: JSON.stringify(body),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok) { console.log(`  ✗ HTTP ${resp.status}: ${JSON.stringify(data).slice(0, 300)}\n`); return; }
  const msg = data?.choices?.[0]?.message ?? {};
  console.log(`  finish_reason: ${data?.choices?.[0]?.finish_reason}`);
  console.log(`  tool_calls:   ${JSON.stringify(msg.tool_calls ?? null)}`);
  console.log(`  content:      ${(msg.content ?? "").slice(0, 120)}\n`);
}

async function runStream(forceTool, thinking) {
  console.log(`─── stream${forceTool ? " (tool_choice 强制)" : ""}${thinking === false ? " (thinking 关闭)" : ""} ───`);
  const body = {
    model,
    messages: [{ role: "user", content: "北京现在天气怎么样？" }],
    tools: TOOLS,
    stream: true,
    max_tokens: 200,
  };
  if (forceTool) body.tool_choice = { type: "function", function: { name: "get_weather" } };
  if (thinking === false) body.thinking = { type: "disabled" };
  const resp = await fetch(url, {
    method: "POST",
    headers: REQUEST_HEADERS,
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const err = await resp.text().catch(() => "");
    console.log(`  ✗ HTTP ${resp.status}: ${err.slice(0, 300)}\n`);
    return;
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // 累积流式 tool_calls 分片
  const toolCalls = [];
  let sawToolCallDelta = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const json = JSON.parse(payload);
        const tc = json?.choices?.[0]?.delta?.tool_calls;
        if (tc && tc.length) {
          sawToolCallDelta = true;
          for (const t of tc) {
            const idx = t.index ?? 0;
            if (!toolCalls[idx]) toolCalls[idx] = { id: "", type: "", function: { name: "", arguments: "" } };
            if (t.id) toolCalls[idx].id += t.id;
            if (t.type) toolCalls[idx].type = t.type;
            if (t.function?.name) toolCalls[idx].function.name += t.function.name;
            if (t.function?.arguments) toolCalls[idx].function.arguments += t.function.arguments;
          }
        }
      } catch {}
    }
  }
  console.log(`  saw delta.tool_calls 分片: ${sawToolCallDelta}`);
  console.log(`  重建 tool_calls: ${JSON.stringify(toolCalls)}\n`);
}

await runNonStream(false);
await runNonStream(true);
await runStream(false);
await runStream(true);
// ★ Gate 2 相关：关闭 thinking 后 tool_calls 是否仍正常（worker 在 DISABLE_THINKING=true 时下发 thinking:{type:"disabled"}）
await runNonStream(false, false);
await runStream(false, false);
console.log("─── 完成 ───");
