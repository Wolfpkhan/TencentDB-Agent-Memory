/**
 * OpenCode Session Init — Extractor.
 *
 * 解析用户从 opencode `question` 工具的回复。
 *
 * opencode 回写格式（见 https://opencode.ai/docs/tools/#question）：
 *   "Answers are returned as arrays of labels"
 *
 * tool_result content 可能是：
 *   1. JSON 数组:  [{"label":"Team A (abcd1234)"}]
 *   2. JSON 对象:  {"answers":[{"label":"..."}]}  （兼容变体）
 *   3. 纯文本:     Team A (abcd1234)               （custom answer 兜底）
 *
 * 此外沿用 codebuddy extractor 的 substring 兜底匹配策略，
 * 在无关 user 消息文本中也能"碰巧"匹配到 team/agent/task 名。
 */

import type { SessionInitData, TeamOption } from "../types.js";
import { SKIP_LABEL, ASSET_CONFIRM_YES, ASSET_CONFIRM_NO } from "./form.js";

// ── Markers ────────────────────────────────────────────────────────────────────

const SKIP_RE = /skip|no association|passthrough|不关联|跳过/i;
export const BYPASS_MARKER = "__bypass__" as const;

/**
 * 从用户答复中提取 asset_confirm 选择。
 * 返回 true=是（关联资产），false=否（bypass），null=未识别。
 */
export function extractAssetConfirm(content: string): boolean | null {
  const labels = parseAnswerLabels(content);
  const hay = labels.length > 0 ? labels.join(" ") : content;

  if (hay.includes(ASSET_CONFIRM_YES) || /yes.*associate|associate.*yes|确认.*关联|是.*关联/i.test(hay)) {
    return true;
  }
  if (hay.includes(ASSET_CONFIRM_NO) || /no.*skip|skip.*now|不关联|否/i.test(hay)) {
    return false;
  }
  return null;
}

// ── Answer parsing ─────────────────────────────────────────────────────────────

/**
 * Parse opencode's tool_result content into an array of label strings.
 *
 * Handles:
 *   - JSON array:  [{"label":"Team A (abcd1234)"}]
 *   - JSON object: {"answers":[{"label":"..."}]}
 *   - Plain text / custom answer
 */
export function parseAnswerLabels(content: string): string[] {
  const trimmed = content.trim();

  // Try JSON parse
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const labels = extractLabelsFromJson(parsed);
      if (labels.length > 0) return labels;
    } catch {
      // fall through to text parsing
    }
  }

  // Plain text — treat entire content as a single label
  if (trimmed) return [trimmed];
  return [];
}

function extractLabelsFromJson(parsed: unknown): string[] {
  const labels: string[] = [];

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const label = getLabelFromItem(item);
      if (label) labels.push(label);
    }
    return labels;
  }

  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    // {"answers": [...]}
    if (Array.isArray(obj.answers)) {
      for (const item of obj.answers) {
        const label = getLabelFromItem(item);
        if (label) labels.push(label);
      }
      return labels;
    }
    // {"result": [...]} or {"result": {"answers": [...]}}
    if (obj.result) {
      return extractLabelsFromJson(obj.result);
    }
    // single object with label
    const label = getLabelFromItem(obj);
    if (label) labels.push(label);
  }

  return labels;
}

function getLabelFromItem(item: unknown): string | null {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const obj = item as Record<string, unknown>;
    if (typeof obj.label === "string") return obj.label;
    if (typeof obj.answer === "string") return obj.answer;
    if (typeof obj.value === "string") return obj.value;
  }
  return null;
}

// ── Team 匹配 ──────────────────────────────────────────────────────────────────

/**
 * 轮1 提取：从用户答复中识别选定的 team_id。
 */
export function extractTeamFromOptionText(
  content: string,
  cachedTeams: TeamOption[],
): string | null {
  if (cachedTeams.length === 0) return null;

  const labels = parseAnswerLabels(content);
  const hay = labels.length > 0 ? labels.join(" ") : content;

  // 检测"跳过"→ bypass
  if (SKIP_RE.test(hay.trim())) {
    return BYPASS_MARKER;
  }

  return matchTeamInText(hay, cachedTeams) ?? matchTeamInText(content, cachedTeams);
}

function matchTeamInText(hay: string, cachedTeams: TeamOption[]): string | null {
  const trimmed = hay.trim();

  const exactFull = cachedTeams.find(
    (t) => `${t.team_name} (${t.team_id.slice(-8)})` === trimmed,
  );
  if (exactFull) return exactFull.team_id;

  const exactName = cachedTeams.find((t) => t.team_name === trimmed);
  if (exactName) return exactName.team_id;

  const suffixMatch = trimmed.match(/\((\w{8})\)$/);
  if (suffixMatch) {
    const exactSuffix = cachedTeams.find((t) => t.team_id.slice(-8) === suffixMatch[1]);
    if (exactSuffix) return exactSuffix.team_id;
  }

  const sorted = [...cachedTeams].sort((a, b) => b.team_name.length - a.team_name.length);
  for (const t of sorted) {
    if (hay.includes(t.team_name)) return t.team_id;
  }
  for (const t of cachedTeams) {
    if (hay.includes(t.team_id.slice(-8))) return t.team_id;
  }
  return null;
}

// ── Agent / Task 匹配 ─────────────────────────────────────────────────────────

/**
 * 轮2 提取：从用户答复中识别 agent + task，**强制限定在已选定的 team 内**。
 *
 * opencode 支持 agent + task 在同一个 question 调用中同时提问，
 * 所以 answers 数组可能包含两个 label：[agent_label, task_label]。
 * 我们按 team 内匹配优先级区分：先匹 agent，剩余的匹 task。
 */
export function extractFromOptionText(
  content: string,
  cachedTeams: TeamOption[],
  selectedTeamId?: string,
): SessionInitData | null {
  const team = selectedTeamId
    ? cachedTeams.find((t) => t.team_id === selectedTeamId)
    : cachedTeams.length === 1
      ? cachedTeams[0]
      : null;
  if (!team) return null;

  const labels = parseAnswerLabels(content);
  const allText = labels.length > 0 ? labels.join(" ") : content;

  // 检测 Agent 选了"跳过"→ bypass
  if (SKIP_RE.test(allText.trim())) {
    return { agent_id: BYPASS_MARKER };
  }

  // 尝试每个 label 匹配 agent / task
  let agentId: string | null = null;
  let taskId: string | undefined;
  const remainingLabels: string[] = [];

  for (const label of labels) {
    if (!agentId) {
      const matched = matchAgentInTeam(label, team);
      if (matched) {
        agentId = matched;
        continue;
      }
    }
    if (!taskId) {
      const matched = matchTaskInTeam(label, team);
      if (matched) {
        taskId = matched;
        continue;
      }
    }
    remainingLabels.push(label);
  }

  // Fallback: scan combined text
  if (!agentId) agentId = matchAgentInTeam(allText, team);
  if (!taskId) taskId = matchTaskInTeam(allText, team);

  // Fallback: try remaining labels for agent/task
  if (!agentId || !taskId) {
    const remaining = remainingLabels.join(" ") || allText;
    if (!agentId) agentId = matchAgentInTeam(remaining, team);
    if (!taskId) taskId = matchTaskInTeam(remaining, team);
  }

  if (!agentId) return null;

  return { agent_id: agentId, task_id: taskId };
}

function matchAgentInTeam(text: string, team: TeamOption): string | null {
  const trimmed = text.trim();

  const exactFull = team.agents.find(
    (a) => `${a.agent_name} (${a.agent_id.slice(-8)})` === trimmed,
  );
  if (exactFull) return exactFull.agent_id;

  const exactName = team.agents.find((a) => a.agent_name === trimmed);
  if (exactName) return exactName.agent_id;

  const suffixMatch = trimmed.match(/\((\w{8})\)$/);
  if (suffixMatch) {
    const exactSuffix = team.agents.find((a) => a.agent_id.slice(-8) === suffixMatch[1]);
    if (exactSuffix) return exactSuffix.agent_id;
  }

  const sorted = [...team.agents].sort((a, b) => b.agent_name.length - a.agent_name.length);
  for (const a of sorted) {
    if (text.includes(a.agent_name)) return a.agent_id;
  }
  for (const a of team.agents) {
    if (text.includes(a.agent_id.slice(-8))) return a.agent_id;
  }
  return null;
}

function matchTaskInTeam(text: string, team: TeamOption): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();

  const exactFull = team.tasks.find((t) => `${t.task_name} (${t.task_id.slice(-8)})` === trimmed);
  if (exactFull) return exactFull.task_id;

  const exactName = team.tasks.find((t) => t.task_name === trimmed);
  if (exactName) return exactName.task_id;

  const suffixMatch = trimmed.match(/\((\w{8})\)$/);
  if (suffixMatch) {
    const exactSuffix = team.tasks.find((t) => t.task_id.slice(-8) === suffixMatch[1]);
    if (exactSuffix) return exactSuffix.task_id;
  }

  const sorted = [...team.tasks].sort((a, b) => b.task_name.length - a.task_name.length);
  for (const t of sorted) {
    if (trimmed.includes(t.task_name)) return t.task_id;
  }
  for (const t of team.tasks) {
    if (trimmed.includes(t.task_id.slice(-8))) return t.task_id;
  }
  return undefined;
}

// ── Structured fallback ────────────────────────────────────────────────────────

export function extractStructured(content: string): SessionInitData | null {
  const agentMatch = content.match(/agent\s*[:：=]\s*(\S+)/i);
  if (!agentMatch) return null;
  const agent_id = agentMatch[1].trim();
  if (!agent_id) return null;

  let task_id: string | undefined;
  const taskMatch = content.match(/task\s*[:：=]\s*(\S+)/i);
  if (taskMatch && taskMatch[1] !== "0" && !SKIP_RE.test(taskMatch[1])) {
    task_id = taskMatch[1].trim();
  }
  return { agent_id, task_id };
}

// ── Resolvers ──────────────────────────────────────────────────────────────────

export function resolveAgent(
  rawAgentId: string,
  cachedTeams: TeamOption[],
  selectedTeamId?: string,
): string {
  const team = selectedTeamId
    ? cachedTeams.find((t) => t.team_id === selectedTeamId)
    : cachedTeams.length === 1
      ? cachedTeams[0]
      : null;
  if (team && /^\d+$/.test(rawAgentId)) {
    const num = parseInt(rawAgentId, 10);
    if (num > 0 && num <= team.agents.length) {
      return team.agents[num - 1].agent_id;
    }
  }
  return rawAgentId;
}

export function resolveTask(
  rawTaskId: string | undefined,
  cachedTeams: TeamOption[],
  agentHintId?: string,
  selectedTeamId?: string,
): string | undefined {
  if (!rawTaskId) return undefined;
  const team = selectedTeamId
    ? cachedTeams.find((t) => t.team_id === selectedTeamId)
    : cachedTeams.length === 1
      ? cachedTeams[0]
      : null;
  if (team && /^\d+$/.test(rawTaskId)) {
    const num = parseInt(rawTaskId, 10);
    if (num > 0 && num <= team.tasks.length) {
      return team.tasks[num - 1].task_id;
    }
  }
  return rawTaskId;
}
