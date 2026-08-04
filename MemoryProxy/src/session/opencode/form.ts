/**
 * OpenCode Session Init Form — `question` tool_call.
 *
 * OpenCode 内置 `question` 工具（见 https://opencode.ai/docs/tools/#question），
 * 支持 header + question + options[{label,description}] + multiple。
 * 用户可选项或"Type your own answer"，答案以 label 数组回写。
 *
 * 与 CodeBuddy 的 ask_followup_question 区别：
 *   - Tool name: `question`
 *   - 无 title 字段；每条 question 用 header（≤30 字符）做标题
 *   - options 是 {label, description} 对象数组，不是纯字符串
 *   - 答案回写格式：[{label:"..."}] 数组
 *   - ID prefix: call_oc_session_init_ (OpenAI) / toolu_oc_session_init_ (Anthropic)
 *
 * 支持 OpenAI + Anthropic 双协议（与 codebuddy form 结构对齐）。
 */

import type { TeamOption } from "../types.js";

// ── Constants ──────────────────────────────────────────────────────────────────

export const TOOL_NAME = "question";
export const TOOLCALL_PREFIXES = ["call_oc_session_init_", "toolu_oc_session_init_"] as const;

export const TEAM_FORM_HEADER = "Select Team";
export const AGENT_FORM_HEADER = "Select Agent";
export const TASK_FORM_HEADER = "Select Task";
export const RETRY_SUFFIX = " — retry";
export const ASSET_CONFIRM_HEADER = "Associate Team Assets";

export const SKIP_LABEL = "Skip (no association, passthrough)";
export const PATH_SEP = " / ";

export const ASSET_CONFIRM_YES = "Yes, associate team assets";
export const ASSET_CONFIRM_NO = "No, skip for now";

/** Returns true if the given string contains any opencode form header marker. */
export function containsFormTitle(s: string): boolean {
  return (
    s.includes(TEAM_FORM_HEADER) ||
    s.includes(AGENT_FORM_HEADER) ||
    s.includes(TASK_FORM_HEADER) ||
    s.includes(ASSET_CONFIRM_HEADER)
  );
}

/** Returns true if a tool_call id belongs to an opencode session-init form. */
export function isSessionInitToolCallId(id: string): boolean {
  return TOOLCALL_PREFIXES.some((p) => id.startsWith(p));
}

// ── Form Data ──────────────────────────────────────────────────────────────────

export type FormStage = "asset_confirm" | "team" | "agent_task";

export interface FormData {
  teams: TeamOption[];
  stage: FormStage;
  selectedTeamId?: string;
  retry?: boolean;
  stream?: boolean;
  modelId?: string;
  protocol?: "openai" | "anthropic";
}

// ── Question builder ───────────────────────────────────────────────────────────

/**
 * opencode question 工具的 input schema:
 *   { questions: [{ question, header, options: [{label, description}], multiple }] }
 */
interface OpenCodeOption {
  label: string;
  description?: string;
}

interface OpenCodeQuestion {
  question: string;
  header: string;
  options: OpenCodeOption[];
  multiple: boolean;
}

interface QuestionArgs {
  questions: OpenCodeQuestion[];
}

function buildQuestionArgs(data: FormData): QuestionArgs {
  const { teams, stage, selectedTeamId, retry } = data;
  const questions: OpenCodeQuestion[] = [];

  const headerSuffix = retry ? RETRY_SUFFIX : "";

  if (stage === "asset_confirm") {
    questions.push({
      question: "Do you want to associate team memory assets (Skills, Chat Memory, Knowledge) with this session?",
      header: (ASSET_CONFIRM_HEADER + headerSuffix).slice(0, 30),
      options: [
        { label: ASSET_CONFIRM_YES, description: "Bind this session to a team / agent / task to enable memory injection" },
        { label: ASSET_CONFIRM_NO, description: "Passthrough mode — no memory, skills, or knowledge injected" },
      ],
      multiple: false,
    });
    return { questions };
  }

  if (stage === "team") {
    questions.push({
      question: "Select the Team for this session:",
      header: (TEAM_FORM_HEADER + headerSuffix).slice(0, 30),
      options: teams.map((t) => ({
        label: `${t.team_name} (${t.team_id.slice(-8)})`,
        description: `${t.agents.length} agent(s), ${t.tasks.length} task(s)`,
      })),
      multiple: false,
    });
    return { questions };
  }

  // stage === "agent_task" — opencode supports multiple questions in one call,
  // so we can ask agent + task simultaneously (unlike codebuddy which sends
  // them in a flat single-question form).
  const team = teams.find((t) => t.team_id === selectedTeamId) ?? teams[0];
  if (!team) return { questions };

  if (team.agents.length > 0) {
    questions.push({
      question: `Select an Agent under "${team.team_name}":`,
      header: (AGENT_FORM_HEADER + headerSuffix).slice(0, 30),
      options: team.agents.map((a) => ({
        label: `${a.agent_name} (${a.agent_id.slice(-8)})`,
        description: a.description,
      })),
      multiple: false,
    });
  }

  const taskOptions: OpenCodeOption[] = team.tasks.map((tk) => {
    if (tk.isDefault) {
      return { label: tk.task_name, description: "No specific task" };
    }
    return {
      label: `${tk.task_name} (${tk.task_id.slice(-8)})`,
      description: undefined,
    };
  });
  if (taskOptions.length > 0) {
    questions.push({
      question: `Select a Task under "${team.team_name}":`,
      header: (TASK_FORM_HEADER + headerSuffix).slice(0, 30),
      options: taskOptions,
      multiple: false,
    });
  }

  return { questions };
}

// ── Form Response Builder ──────────────────────────────────────────────────────

/**
 * Build a fake form response (OpenAI or Anthropic protocol).
 * opencode 主要走 OpenAI 协议（@ai-sdk/openai-compatible），但也支持 Anthropic。
 */
export function buildFormResponse(data: FormData): Response {
  const model = data.modelId ?? "unknown";
  const created = Math.floor(Date.now() / 1000);
  const args = buildQuestionArgs(data);

  if (data.protocol === "anthropic") {
    const msgId = "msg_oc_session_init_" + Date.now();
    const toolUseId = "toolu_oc_session_init_" + Date.now();
    if (data.stream) {
      return buildAnthropicStreamingResponse(msgId, model, toolUseId, args);
    }
    return buildAnthropicNonStreamingResponse(msgId, model, toolUseId, args);
  }

  const id = "oc-session-init-" + Date.now();
  const toolCallId = "call_oc_session_init_" + Date.now();
  if (data.stream) {
    return buildOpenAIStreamingResponse(id, created, model, toolCallId, args);
  }
  return buildOpenAINonStreamingResponse(id, created, model, toolCallId, args);
}

// ── OpenAI Non-streaming ───────────────────────────────────────────────────────

function buildOpenAINonStreamingResponse(
  id: string,
  created: number,
  model: string,
  toolCallId: string,
  args: QuestionArgs,
): Response {
  return new Response(JSON.stringify({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: toolCallId,
          type: "function",
          function: {
            name: TOOL_NAME,
            arguments: JSON.stringify(args),
          },
        }],
      },
      finish_reason: "tool_calls",
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

// ── OpenAI Streaming ───────────────────────────────────────────────────────────

function buildOpenAIStreamingResponse(
  id: string,
  created: number,
  model: string,
  toolCallId: string,
  args: QuestionArgs,
): Response {
  const encoder = new TextEncoder();
  const argsStr = JSON.stringify(args);

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id, object: "chat.completion.chunk", created, model,
        choices: [{
          index: 0,
          delta: {
            role: "assistant",
            content: null,
            tool_calls: [{
              index: 0,
              id: toolCallId,
              type: "function",
              function: { name: TOOL_NAME, arguments: "" },
            }],
          },
          finish_reason: null,
        }],
      })}\n\n`));

      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id, object: "chat.completion.chunk", created, model,
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              function: { arguments: argsStr },
            }],
          },
          finish_reason: null,
        }],
      })}\n\n`));

      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id, object: "chat.completion.chunk", created, model,
        choices: [{
          index: 0,
          delta: {},
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })}\n\n`));

      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" },
  });
}

// ── Anthropic Non-streaming ────────────────────────────────────────────────────

function buildAnthropicNonStreamingResponse(
  msgId: string,
  model: string,
  toolUseId: string,
  args: QuestionArgs,
): Response {
  return new Response(JSON.stringify({
    id: msgId,
    type: "message",
    role: "assistant",
    model,
    content: [{
      type: "tool_use",
      id: toolUseId,
      name: TOOL_NAME,
      input: args,
    }],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

// ── Anthropic Streaming ────────────────────────────────────────────────────────

function buildAnthropicStreamingResponse(
  msgId: string,
  model: string,
  toolUseId: string,
  args: QuestionArgs,
): Response {
  const encoder = new TextEncoder();
  const inputJson = JSON.stringify(args);
  const sse = (event: string, d: unknown) =>
    encoder.encode(`event: ${event}\ndata: ${JSON.stringify(d)}\n\n`);

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(sse("message_start", {
        type: "message_start",
        message: {
          id: msgId, type: "message", role: "assistant", model,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }));

      controller.enqueue(sse("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: toolUseId, name: TOOL_NAME, input: {} },
      }));

      controller.enqueue(sse("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: inputJson },
      }));

      controller.enqueue(sse("content_block_stop", { type: "content_block_stop", index: 0 }));

      controller.enqueue(sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 0 },
      }));

      controller.enqueue(sse("message_stop", { type: "message_stop" }));
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" },
  });
}
