/**
 * OpenCode Session Init — Public API.
 *
 * 独立的 opencode session-init 实现：
 *   - Form: opencode 内置 `question` tool_call
 *   - Extractor: JSON answer array [{label:"..."}] + substring 兜底
 *   - Cleaner: tool_call_id 前缀检测 (call_oc_session_init_ / toolu_oc_session_init_)
 *   - 无分页、无选项数限制（opencode question 工具原生支持多选项 + 多问题）
 */

export { handleSessionInit } from "./init.js";
export type { SessionRequestContext, SessionInitResult } from "./init.js";

export { buildFormResponse, containsFormTitle, isSessionInitToolCallId } from "./form.js";
export {
  TOOL_NAME, TOOLCALL_PREFIXES, SKIP_LABEL,
  TEAM_FORM_HEADER, AGENT_FORM_HEADER, TASK_FORM_HEADER, ASSET_CONFIRM_HEADER,
  ASSET_CONFIRM_YES, ASSET_CONFIRM_NO,
} from "./form.js";
export type { FormData, FormStage } from "./form.js";

export { extractFromOptionText, extractTeamFromOptionText, extractAssetConfirm, extractStructured, resolveAgent, resolveTask, BYPASS_MARKER } from "./extractor.js";
export { parseAnswerLabels } from "./extractor.js";
export { getLastUserMessageText } from "./cleaner.js";
