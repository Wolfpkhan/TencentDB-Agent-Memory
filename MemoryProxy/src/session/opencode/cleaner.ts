/**
 * OpenCode Session Init — LastUser text extractor.
 *
 * opencode 的 question 工具回写格式：
 *   [N-2] role=assistant  tool_calls=[{id:"call_oc_session_init_...", function:{name:"question"}}]
 *   [N-1] role=tool       tool_call_id=call_oc_session_init_...  content=<JSON answer array>
 *   [N]   role=user       content=<additional text> 或普通 user 消息
 *
 * getLastUserMessageText 扫描 user + tool 消息，优先返回 session-init 工具链相关的文本。
 */

import { containsFormTitle } from "./form.js";

interface RawMessage {
  role?: string;
  content?: unknown;
  tool_calls?: unknown;
  [key: string]: unknown;
}

interface AnthropicBlock {
  type?: unknown;
  text?: unknown;
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Get text from last user or tool message containing form answer data.
 *
 * opencode writes form responses as `role: "tool"` messages with
 * `tool_call_id` matching the session-init `question` tool call.
 * We look at BOTH user messages AND tool messages — picking the LAST
 * relevant one, whichever role it has.
 */
export function getLastUserMessageText(messages: RawMessage[]): string {
  let best = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i].role;
    if (role !== "user" && role !== "tool") continue;

    const text = getMessageText(messages[i]);
    if (!text) continue;

    // Tool messages linked to a session-init tool_call are always relevant
    const tcid = (messages[i] as any).tool_call_id as string | undefined;
    if (role === "tool" && tcid && /call_oc_session_init_|toolu_oc_session_init_/.test(tcid)) {
      return text;
    }

    // User messages with form markers have high priority
    if (role === "user" && containsFormTitle(text)) {
      return text;
    }

    // Remember the last user text as fallback
    if (!best && role === "user") {
      best = text;
    }
  }
  return best;
}

function getMessageText(msg: RawMessage): string {
  const content = msg.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const raw of content as AnthropicBlock[]) {
      if (raw.type === "text" && typeof raw.text === "string") {
        parts.push(raw.text);
      }
    }
    return parts.join("\n");
  }
  return JSON.stringify(content ?? "");
}
