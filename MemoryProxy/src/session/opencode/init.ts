/**
 * OpenCode Session Initialization — 状态机入口.
 *
 * Flow (mirrors codebuddy but uses opencode `question` tool):
 *   1. uninitialized → 内核拉 teams[], 发 `question` form (asset_confirm)
 *   2. pending_asset_confirm → 解析 yes/no
 *   3. pending_team_select → 解析 team, 发 agent_task form
 *   4. pending_agent_task → 解析 agent+task, fetch 详情, register, inject
 *   5. initialized → 每次请求 strip + inject
 *
 * opencode 支持 agent + task 在同一 question 调用中同时提问，
 * 所以 stage="agent_task" 会一次发两个 question（agent + task）。
 */

import type { SessionInitConfig } from "../../types.js";
import type {
  AgentDetail,
  SessionInitData,
  SessionInitState,
  SessionRegistrationData,
  TaskDetail,
  TeamOption,
} from "../types.js";
import { DEFAULT_TASK_LABEL } from "../types.js";
import { SessionStore } from "../store.js";
import { buildSessionInfo } from "../registrar.js";
import { injectSessionContextWithToggles } from "../context-injector.js";
import type { MetadataClient } from "../../meta/client.js";
import { resolvePresetIdentity, type PresetIdentity } from "../preset.js";

import { buildFormResponse, FormData } from "./form.js";
import {
  extractFromOptionText,
  extractTeamFromOptionText,
  extractAssetConfirm,
  extractStructured,
  resolveAgent,
  resolveTask,
  BYPASS_MARKER,
} from "./extractor.js";
import { getLastUserMessageText } from "./cleaner.js";

// ── Types ──────────────────────────────────────────────────────────────────────

export interface SessionRequestContext {
  stream: boolean;
  modelId: string;
  protocol?: "openai" | "anthropic";
}

export interface SessionInitResult {
  intercepted: boolean;
  response?: Response;
  messages?: Record<string, unknown>[];
  sessionInfo?: import("../types.js").SessionInfo | null;
  justRegistered?: boolean;
  agentDetail?: AgentDetail | null;
  taskDetail?: TaskDetail | null;
  bypassed?: boolean;
  systemAppend?: string | null;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

type MessageArr = Record<string, unknown>[];

function isFreshOCConversation(messages: MessageArr): boolean {
  let userCount = 0;
  for (const m of messages) {
    const role = (m.role as string) ?? "";
    if (role === "assistant" || role === "tool") return false;
    if (role === "user") userCount++;
    if (userCount > 1) return false;
  }
  return userCount <= 1;
}

async function fetchTeamsAndAgents(
  userId: string,
  config: SessionInitConfig,
  metadataClient: MetadataClient,
): Promise<{ teams: TeamOption[] }> {
  const teamsRaw = await metadataClient.listTeams(userId);
  const teams: TeamOption[] = [];

  const teamResults = await Promise.all(
    teamsRaw.map(async (t) => {
      const [agentsRaw, tasksRaw] = await Promise.all([
        metadataClient.listAgents(t.team_id, userId),
        metadataClient.listTasks(t.team_id),
      ]);
      const tasks = tasksRaw.map((tk) => ({
        task_id: tk.task_id,
        task_name: tk.title,
      }));
      if (config.defaultTaskId) {
        tasks.unshift({
          task_id: config.defaultTaskId,
          task_name: DEFAULT_TASK_LABEL,
          isDefault: true,
        });
      }
      return {
        team_id: t.team_id,
        team_name: t.name,
        agents: agentsRaw.map((a) => ({
          agent_id: a.agent_id,
          agent_name: a.name,
          description: a.description ?? undefined,
        })),
        tasks,
      };
    }),
  );
  teams.push(...teamResults);
  return { teams };
}

function findTeamIdForAgent(teams: TeamOption[], agentId: string): string | undefined {
  for (const team of teams) {
    if (team.agents.some((a) => a.agent_id === agentId)) return team.team_id;
  }
  return undefined;
}

function buildRegistrationData(
  extracted: SessionInitData,
  cachedTeams: TeamOption[],
  sessionId: string,
  userId: string,
): SessionRegistrationData | null {
  const teamId = findTeamIdForAgent(cachedTeams, extracted.agent_id);
  if (!teamId) return null;
  return {
    team_id: teamId,
    user_id: userId,
    agent_id: extracted.agent_id,
    task_id: extracted.task_id,
    session_id: sessionId,
  };
}

function applyArtifactsAndContext(
  messages: MessageArr,
  agentDetail: AgentDetail | null | undefined,
  taskDetail: TaskDetail | null | undefined,
  sessionKey: string,
  config: SessionInitConfig,
): MessageArr {
  const injected = injectSessionContextWithToggles(messages, agentDetail, taskDetail, config, sessionKey);
  if (injected !== messages) {
    const finalRoles = (injected as unknown[]).map((m: any) => m.role);
    console.log(
      `[session-init:oc] session=${sessionKey} processed: ${messages.length} msgs, ` +
        `ctx=${agentDetail ? "Y" : "N"}/${taskDetail ? "Y" : "N"} final=[${finalRoles.join(",")}]`,
    );
  }
  return injected as MessageArr;
}

async function completeRegistration(
  resolved: SessionInitData,
  state: SessionInitState,
  cachedTeams: TeamOption[],
  compositeKey: string,
  sessionKey: string,
  userId: string | null,
  config: SessionInitConfig,
  store: SessionStore,
  messages: MessageArr,
  metadataClient?: MetadataClient,
  userKey?: string,
  spaceId?: string,
): Promise<SessionInitResult> {
  const regUserId = (state as any).userId || userId;
  if (!regUserId) {
    console.warn(`[session-init:oc] session=${compositeKey} no user_id available → bypass`);
    await store.set(compositeKey, { status: "initialized", bypassed: true } as SessionInitState);
    return { intercepted: false, bypassed: true, justRegistered: true };
  }
  if (!resolved.task_id) {
    console.warn(
      `[session-init:oc] session=${compositeKey} agent=${resolved.agent_id} without task → bypass (task required for injection)`,
    );
    await store.set(compositeKey, { status: "initialized", bypassed: true } as SessionInitState);
    return { intercepted: false, bypassed: true, justRegistered: true };
  }
  const regData = buildRegistrationData(resolved, cachedTeams, sessionKey, regUserId);
  if (!regData) {
    console.warn(
      `[session-init:oc] session=${compositeKey} agent=${resolved.agent_id} not bound to any team → bypass`,
    );
    await store.set(compositeKey, { status: "initialized", bypassed: true } as SessionInitState);
    return { intercepted: false, bypassed: true, justRegistered: true };
  }

  let agentDetail: AgentDetail | null = null;
  let taskDetail: TaskDetail | null = null;

  if (metadataClient) {
    const shouldFetchTask = regData.task_id && regData.task_id !== config.defaultTaskId;
    const [agentRes, taskRes] = await Promise.allSettled([
      metadataClient.getAgent(resolved.agent_id).then((a) => ({
        id: a.agent_id,
        name: a.name,
        description: a.description ?? undefined,
        prompt: a.prompt ?? undefined,
      })),
      shouldFetchTask
        ? metadataClient.getTask(regData.task_id!).then((t) => ({
            id: t.task_id,
            name: t.title,
            description: t.description ?? undefined,
          }))
        : Promise.resolve(null),
    ]);
    if (agentRes.status === "fulfilled") agentDetail = agentRes.value;
    else console.warn(`[session-init:oc] getAgent failed: ${String(agentRes.reason)}`);
    if (taskRes.status === "fulfilled") taskDetail = taskRes.value;
    else console.warn(`[session-init:oc] getTask failed: ${String(taskRes.reason)}`);
  }

  const sessionInfo = buildSessionInfo(regData, userKey, spaceId);
  console.log(
    `[session-init:oc] session=${compositeKey} → initialized ` +
      `agent=${resolved.agent_id} task=${regData.task_id ?? "-"} team=${regData.team_id} user=${sessionInfo.user_id}`,
  );

  if (
    metadataClient &&
    typeof metadataClient.appendParticipationLog === "function" &&
    regData.task_id
  ) {
    metadataClient
      .appendParticipationLog({
        team_id: regData.team_id,
        task_id: regData.task_id,
        agent_id: regData.agent_id,
        user_id: regData.user_id,
        source: "context_proxy:opencode",
      })
      .catch((err: unknown) => {
        console.warn(
          `[session-init:oc] participation-log append failed for session=${compositeKey}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  const nextState: SessionInitState = {
    status: "initialized",
    keyId: sessionKey,
    startedAt: state.startedAt,
    attemptCount: state.attemptCount,
    sessionInfo,
    userId: regUserId,
    cachedTeams: state.cachedTeams ?? cachedTeams,
    selectedTeamId: state.selectedTeamId,
    agentDetail,
    taskDetail,
  };
  await store.set(compositeKey, nextState);

  const out = applyArtifactsAndContext(messages, agentDetail, taskDetail, compositeKey, config);
  return {
    intercepted: false,
    messages: out,
    sessionInfo,
    justRegistered: true,
    agentDetail,
    taskDetail,
  };
}

// ── Main Handler ───────────────────────────────────────────────────────────────

export async function handleSessionInit(
  sessionKey: string,
  userId: string | null,
  messages: MessageArr,
  config: SessionInitConfig,
  store: SessionStore,
  reqCtx: SessionRequestContext,
  metadataClient?: MetadataClient,
  userKey?: string,
  spaceId?: string,
  presetIdentity?: PresetIdentity,
  agentSource: string = "opencode",
): Promise<SessionInitResult> {
  const compositeKey = `${agentSource}:${sessionKey}`;
  if (sessionKey === "unknown" || !sessionKey) return { intercepted: false };

  const state = store.get(compositeKey);

  // ── Safety net: state 丢失但对话已有历史 → 跳过 init ──
  if ((!state || state.status === "uninitialized") && !isFreshOCConversation(messages)) {
    console.warn(
      `[session-init:oc] session=${compositeKey} state lost but conversation has history, skipping init`,
    );
    return { intercepted: false };
  }

  // ── Case 1: Uninitialized → 先弹 asset_confirm ──
  if (!state || state.status === "uninitialized") {
    if (!userId) {
      console.warn(`[session-init:oc] session=${compositeKey} no userId, passing through unintercepted`);
      return { intercepted: false };
    }
    if (!metadataClient) {
      console.warn(`[session-init:oc] session=${compositeKey} no metadataClient, passing through unintercepted`);
      return { intercepted: false };
    }

    let teams: TeamOption[];
    try {
      const cfg = await fetchTeamsAndAgents(userId, config, metadataClient);
      teams = cfg.teams;
    } catch (err) {
      console.warn(
        `[session-init:oc] session=${compositeKey} kernel unavailable for user=${userId}, passing through unintercepted: ${err instanceof Error ? err.message : String(err)}`,
      );
      await store.set(compositeKey, {
        status: "initialized", keyId: sessionKey, startedAt: Date.now(),
        attemptCount: 0, userId, sessionInfo: null, agentDetail: null, taskDetail: null,
        bypassed: true,
      } as SessionInitState);
      return { intercepted: false, bypassed: true, justRegistered: true };
    }

    const totalAgents = teams.reduce((acc, t) => acc + t.agents.length, 0);
    if (totalAgents === 0) {
      console.warn(`[session-init:oc] session=${compositeKey} user=${userId} has no active agents, passing through`);
      await store.set(compositeKey, {
        status: "initialized", keyId: sessionKey, startedAt: Date.now(),
        attemptCount: 0, userId, cachedTeams: teams, sessionInfo: null,
        agentDetail: null, taskDetail: null, bypassed: true,
      } as SessionInitState);
      return { intercepted: false, bypassed: true, justRegistered: true };
    }

    // ── Header-driven pre-selection ──
    if (presetIdentity && config.headerAutoSelect?.enabled) {
      const pr = resolvePresetIdentity(teams, presetIdentity);

      if (pr.hadMismatch) {
        if (config.headerAutoSelect.onMismatch === "bypass") {
          console.warn(`[session-init:oc] session=${compositeKey} preset mismatch → bypass`);
          await store.set(compositeKey, {
            status: "initialized", keyId: sessionKey, startedAt: Date.now(),
            attemptCount: 0, userId, cachedTeams: teams, sessionInfo: null,
            agentDetail: null, taskDetail: null, bypassed: true,
          } as SessionInitState);
          return { intercepted: false, bypassed: true, justRegistered: true };
        }
        console.warn(`[session-init:oc] session=${compositeKey} preset mismatch → fallback to form`);
      } else if (pr.canRegister) {
        console.log(
          `[session-init:oc] session=${compositeKey} preset hit team=${pr.teamId} agent=${pr.agentId} task=${pr.taskId ?? "-"} → register directly`,
        );
        const seedState: SessionInitState = {
          status: "uninitialized", keyId: sessionKey, startedAt: Date.now(),
          attemptCount: 0, userId, cachedTeams: teams, selectedTeamId: pr.teamId,
        };
        return completeRegistration(
          { agent_id: pr.agentId!, task_id: pr.taskId },
          seedState, teams, compositeKey, sessionKey, userId,
          config, store, messages, metadataClient, userKey, spaceId,
        );
      } else if (pr.teamId) {
        await store.set(compositeKey, {
          status: "pending_agent_task", keyId: sessionKey, startedAt: Date.now(),
          attemptCount: 0, userId, cachedTeams: teams, selectedTeamId: pr.teamId,
        });
        console.log(`[session-init:oc] session=${compositeKey} preset team=${pr.teamId} → pending_agent_task`);
        const fd: FormData = {
          teams, stage: "agent_task", selectedTeamId: pr.teamId,
          stream: reqCtx.stream, modelId: reqCtx.modelId, protocol: reqCtx.protocol,
        };
        return { intercepted: true, response: buildFormResponse(fd) };
      }
    }

    // 弹 asset_confirm
    await store.set(compositeKey, {
      status: "pending_asset_confirm", keyId: sessionKey, startedAt: Date.now(),
      attemptCount: 0, userId, cachedTeams: teams,
    });
    console.log(`[session-init:oc] session=${compositeKey} user=${userId} → pending_asset_confirm (teams=${teams.length})`);
    const fd: FormData = {
      teams, stage: "asset_confirm",
      stream: reqCtx.stream, modelId: reqCtx.modelId, protocol: reqCtx.protocol,
    };
    return { intercepted: true, response: buildFormResponse(fd) };
  }

  // ── Case 1.25: Awaiting asset_confirm ──
  if (state.status === "pending_asset_confirm") {
    const lastUserText = getLastUserMessageText(messages);
    const choice = extractAssetConfirm(lastUserText);

    if (choice === false) {
      await store.set(compositeKey, {
        status: "initialized", keyId: sessionKey, startedAt: state.startedAt,
        attemptCount: state.attemptCount, userId: state.userId, cachedTeams: state.cachedTeams,
        selectedTeamId: undefined, agentDetail: null, taskDetail: null,
        sessionInfo: null, bypassed: true,
      } as SessionInitState);
      console.log(`[session-init:oc] session=${compositeKey} user chose no-asset → bypass`);
      return { intercepted: false, messages: messages as Record<string, unknown>[], bypassed: true, justRegistered: true };
    }

    if (choice === true) {
      const teams = state.cachedTeams ?? [];
      if (teams.length === 1) {
        const onlyTeam = teams[0];
        await store.set(compositeKey, {
          status: "pending_agent_task", keyId: sessionKey, startedAt: state.startedAt,
          attemptCount: 0, userId: state.userId, cachedTeams: teams, selectedTeamId: onlyTeam.team_id,
        });
        console.log(`[session-init:oc] session=${compositeKey} only-team=${onlyTeam.team_id} → pending_agent_task`);
        const fd: FormData = {
          teams, stage: "agent_task", selectedTeamId: onlyTeam.team_id,
          stream: reqCtx.stream, modelId: reqCtx.modelId, protocol: reqCtx.protocol,
        };
        return { intercepted: true, response: buildFormResponse(fd) };
      }

      await store.set(compositeKey, {
        status: "pending_team_select", keyId: sessionKey, startedAt: state.startedAt,
        attemptCount: 0, userId: state.userId, cachedTeams: teams,
      });
      console.log(`[session-init:oc] session=${compositeKey} → pending_team_select (teams=${teams.length})`);
      const fd: FormData = {
        teams, stage: "team",
        stream: reqCtx.stream, modelId: reqCtx.modelId, protocol: reqCtx.protocol,
      };
      return { intercepted: true, response: buildFormResponse(fd) };
    }

    state.attemptCount++;
    if (state.attemptCount >= config.maxRetries) {
      console.warn(`[session-init:oc] session=${compositeKey} asset-confirm max retries, abandoning`);
      await store.set(compositeKey, { status: "initialized", bypassed: true } as SessionInitState);
      return { intercepted: false, bypassed: true, justRegistered: true };
    }
    await store.set(compositeKey, state);
    const fd: FormData = {
      teams: state.cachedTeams ?? [], stage: "asset_confirm", retry: true,
      stream: reqCtx.stream, modelId: reqCtx.modelId, protocol: reqCtx.protocol,
    };
    return { intercepted: true, response: buildFormResponse(fd) };
  }

  // ── Case 1.5: Awaiting team selection ──
  if (state.status === "pending_team_select") {
    const lastUserText = getLastUserMessageText(messages);
    const teamId = extractTeamFromOptionText(lastUserText, state.cachedTeams ?? []);

    if (teamId && teamId !== BYPASS_MARKER) {
      const next: SessionInitState = {
        ...state, status: "pending_agent_task", selectedTeamId: teamId, attemptCount: 0,
      };
      await store.set(compositeKey, next);
      console.log(`[session-init:oc] session=${compositeKey} team=${teamId} → pending_agent_task`);
      const fd: FormData = {
        teams: state.cachedTeams ?? [], stage: "agent_task", selectedTeamId: teamId,
        stream: reqCtx.stream, modelId: reqCtx.modelId, protocol: reqCtx.protocol,
      };
      return { intercepted: true, response: buildFormResponse(fd) };
    }

    state.attemptCount++;
    if (state.attemptCount >= config.maxRetries) {
      console.warn(`[session-init:oc] session=${compositeKey} team-select max retries, abandoning`);
      await store.set(compositeKey, { status: "initialized", bypassed: true } as SessionInitState);
      return { intercepted: false, bypassed: true, justRegistered: true };
    }
    await store.set(compositeKey, state);
    const fd: FormData = {
      teams: state.cachedTeams ?? [], stage: "team", retry: true,
      stream: reqCtx.stream, modelId: reqCtx.modelId, protocol: reqCtx.protocol,
    };
    return { intercepted: true, response: buildFormResponse(fd) };
  }

  // ── Case 2: Awaiting agent + task selection ──
  if (state.status === "pending_agent_task" || state.status === "pending_form") {
    const lastUserText = getLastUserMessageText(messages);
    const cachedTeams = state.cachedTeams ?? [];
    const selectedTeamId = state.selectedTeamId;

    let extracted = extractFromOptionText(lastUserText, cachedTeams, selectedTeamId)
      ?? extractStructured(lastUserText);

    if (extracted && extracted.agent_id === BYPASS_MARKER) {
      console.warn(`[session-init:oc] session=${compositeKey} unexpected bypass in agent_task, treating as extraction failure`);
      extracted = null;
    }

    if (extracted) {
      const resolvedAgentId = resolveAgent(extracted.agent_id, cachedTeams, selectedTeamId);
      const resolvedTaskId = resolveTask(extracted.task_id, cachedTeams, resolvedAgentId, selectedTeamId);
      const resolved: SessionInitData = { agent_id: resolvedAgentId, task_id: resolvedTaskId };

      return await completeRegistration(
        resolved, state, cachedTeams, compositeKey, sessionKey, userId,
        config, store, messages, metadataClient, userKey, spaceId,
      );
    }

    state.attemptCount++;
    if (state.attemptCount >= config.maxRetries) {
      console.warn(`[session-init:oc] session=${compositeKey} max retries, abandoning`);
      await store.set(compositeKey, { status: "initialized", bypassed: true } as SessionInitState);
      return { intercepted: false, bypassed: true, justRegistered: true };
    }
    await store.set(compositeKey, state);
    const fd: FormData = {
      teams: state.cachedTeams ?? [], stage: "agent_task", selectedTeamId: state.selectedTeamId,
      retry: true, stream: reqCtx.stream, modelId: reqCtx.modelId, protocol: reqCtx.protocol,
    };
    return { intercepted: true, response: buildFormResponse(fd) };
  }

  // ── Case 3: Initialized ──
  const bypassed = (state as any).bypassed === true;
  const agent = bypassed ? null : (state.agentDetail ?? null);
  const task = bypassed ? null : (state.taskDetail ?? null);
  const out = applyArtifactsAndContext(messages, agent, task, sessionKey, config);
  return { intercepted: false, messages: out, sessionInfo: state.sessionInfo, bypassed };
}
