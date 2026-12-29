/**
 * RAG 评估工具 - 测试用例
 *
 * 请把下面的示例替换成你自己文档站的问答对：
 *   query: 测试问题
 *   expectedUrls: 期望被检索到的站内文档 URL（部分匹配即可）
 *   keyTerms: 期望回答中包含的关键词（用于快速人工校验）
 *   tags: 用例分类标签
 *   note: 可选备注
 */

export interface TestCase {
  /** 测试问题 */
  query: string;
  /** 期望被检索到的内部文档 URL（部分匹配） */
  expectedUrls: string[];
  /** 期望回答中包含的关键词（用于人工快速判断） */
  keyTerms: string[];
  /** 用例标签 */
  tags: string[];
  /** 备注 */
  note?: string;
}

export const cases: TestCase[] = [
  {
    query: "如何快速开始",
    expectedUrls: ["/guide/getting-started"],
    keyTerms: ["安装", "配置"],
    tags: ["getting-started"],
    note: "示例用例：替换成你的文档路径",
  },
  {
    query: "部署步骤是什么",
    expectedUrls: ["/guide/deployment"],
    keyTerms: ["部署", "构建"],
    tags: ["deployment"],
  },
];

export default cases;
