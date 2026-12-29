/**
 * Agentic 助手端到端测试用例脚本。
 *
 * 前置：
 *   1. 开启 AGENTIC_MODE（worker/wrangler.toml [vars] 加 AGENTIC_MODE = "true"，或部署环境变量）
 *   2. 起本地 worker：cd worker && npx wrangler dev --experimental-vectorize-bind-to-prod
 *   3. 可选 env：WORKER_URL（默认 http://localhost:8787/api/chat）、ORIGIN（默认 http://localhost:8787）
 *
 * 用法（worker/ 目录下）：node scripts/test-agent.mjs
 *
 * 每个用例打印：触发的工具调用、sources 数量、流式回答正文、end/error，最后一行小结。
 * 单用例超时 120s（本地 rerank 偶发 60s 超时属正常，非 bug）。
 */
const WORKER_URL = process.env.WORKER_URL || "http://localhost:8787/api/chat";
const ORIGIN = process.env.ORIGIN || "http://localhost:8787";
const CASE_TIMEOUT_MS = parseInt(process.env.CASE_TIMEOUT_MS || "120000");

/** 测试用例：id / sessionId / message / expect（预期行为，仅作观察参考） */
const CASES = [
  {
    id: 1,
    sessionId: "case1",
    message: "站内有哪些关于部署的文章？",
    expect: "search_docs ×1 → 直接回答",
  },
  {
    id: 2,
    sessionId: "case2",
    message: "站内部署相关的文章主要讲了什么？",
    expect: "search_docs → read_article → 回答",
  },
  {
    id: 3,
    sessionId: "case3",
    message: "比较一下站内两篇不同主题的文章",
    expect: "search_docs ×1–2 → 对比回答",
  },
  {
    id: 4,
    sessionId: "case4",
    message: "推荐一些相关的官方文档或教程",
    expect: "可能触发 search_external → 深入阅读",
  },
  {
    id: 5,
    sessionId: "case5",
    message: "讲讲量子计算的基本原理",
    expect: "search_docs（可能空）→ 自有知识回答，不报错",
  },
  {
    id: 6,
    sessionId: "case6",
    message: "读一下 https://example.com/nope 这篇文章",
    expect: "read_article（URL 不在索引）→ 兜底，不崩溃",
  },
  {
    id: 7,
    sessionId: "case7",
    message: "你好",
    expect: "回归：走 chitchat 快路径，不进 agent loop（无工具指示器）",
  },
  {
    id: "8a",
    sessionId: "case8",
    message: "站内部署相关的文章主要讲了什么？",
    expect: "第一轮 agent loop",
  },
  {
    id: "8b",
    sessionId: "case8",
    message: "那监控呢？",
    expect: "回归：同会话追问，followup 复用上文，无工具调用",
  },
];

async function runCase(c) {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`CASE ${c.id} | session=${c.sessionId}`);
  console.log(`问：${c.message}`);
  console.log(`预期：${c.expect}`);
  console.log(`${"-".repeat(60)}`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CASE_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(WORKER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({
        message: c.message,
        stream: true,
        sessionId: c.sessionId,
      }),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    console.log(`✗ 请求失败：${e.name === "AbortError" ? `超时 ${CASE_TIMEOUT_MS}ms` : e.message}`);
    return;
  }
  clearTimeout(timer);

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    console.log(`✗ HTTP ${res.status}: ${txt.slice(0, 300)}`);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const seen = { tools: [], sources: 0, recLinks: 0, deltaChars: 0, end: false, error: null };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() || "";
    for (const part of parts) {
      const lines = part.split("\n");
      let event = "message";
      let dataStr = "";
      for (const line of lines) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
      }
      if (!dataStr) continue;
      let data;
      try {
        data = JSON.parse(dataStr);
      } catch {
        data = dataStr;
      }

      if (event === "tool_call") {
        seen.tools.push(data.name);
        console.log(`  🔧 tool_call: ${data.name}  args=${JSON.stringify(data.arguments)}`);
      } else if (event === "tool_result") {
        console.log(`     ↳ tool_result: ${data.name} → ${data.summary}`);
      } else if (event === "sources") {
        seen.sources = Array.isArray(data) ? data.length : 0;
        console.log(`  📚 sources: ${seen.sources} 篇`);
      } else if (event === "recommendedLinks") {
        seen.recLinks = Array.isArray(data) ? data.length : 0;
        console.log(`  🔗 recommendedLinks: ${seen.recLinks} 条`);
      } else if (event === "delta") {
        const text = String(data);
        seen.deltaChars += text.length;
        process.stdout.write(text);
      } else if (event === "end") {
        seen.end = true;
        console.log(`\n  ✅ end`);
      } else if (event === "error") {
        seen.error = String(data);
        console.log(`\n  ❌ error: ${data}`);
      }
    }
  }

  console.log(
    `\n--- 小结: tools=[${seen.tools.join(", ")}] sources=${seen.sources} recLinks=${seen.recLinks} deltaChars=${seen.deltaChars} end=${seen.end} error=${seen.error}`
  );
}

(async () => {
  console.log(`Agentic 测试用例（共 ${CASES.length} 个）`);
  console.log(`Worker: ${WORKER_URL}  Origin: ${ORIGIN}`);
  for (const c of CASES) {
    await runCase(c);
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`\n${"=".repeat(60)}`);
  console.log("全部用例执行完毕。");
})();
