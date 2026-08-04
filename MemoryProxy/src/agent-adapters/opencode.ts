/**
 * OpenCode 客户端适配器。
 *
 * opencode 使用 AI SDK + 自定义 provider（通常 @ai-sdk/openai-compatible），
 * 行为接近标准 OpenAI 客户端：
 *   - 协议：OpenAI（/opencode/{spaceId}/v1/chat/completions），也支持 Anthropic
 *   - message.content：字符串或 text block 数组（AI SDK 标准）
 *   - 无 pseudo-XML wrapper（不像 CodeBuddy 的 <user_query> 等）
 *   - 无 cache_control marker、无 fork/sidequery 概念
 *
 * 两个适配点：
 *   - classifyRequest: 恒 "main"
 *   - extractUserText: 走 default 的 joinAllTextBlocks（content 字符串直接返回，
 *     数组则拼接 text block）
 */

import { defaultAdapter } from "./default.js";
import type { AgentAdapter } from "./types.js";

export const opencodeAdapter: AgentAdapter = {
  agentKind: "opencode",

  classifyRequest() {
    return "main";
  },

  extractUserText(content) {
    return defaultAdapter.extractUserText(content);
  },
};
