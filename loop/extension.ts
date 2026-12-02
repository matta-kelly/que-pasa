import type { Context } from "@earendil-works/chord/context";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  type ConversationId,
  type DocumentReader,
  defineExtension,
  defineTool as definePiTool,
  type Extension,
  GenerationTask,
  hook,
  LiveDoc,
  type PromptSection,
} from "@earendil-works/pi-durable";
import { z } from "zod";
import {
  type Agent,
  type Connection,
  isConnection,
  type Json,
  type Middleware,
  type ServiceIdentity,
  type Tool,
} from "../define/index.ts";
import type { FileStore } from "../files/index.ts";
import { jsonSchema, toPiTool } from "./call.ts";
import type { Resources } from "./resources.ts";
import type { ToolEvent } from "./trace.ts";
import { ConversationDoc, MiddlewareDoc, RunDoc, runGoingOn } from "./state.ts";
import { hasResult, messagesOf, userText } from "./transcript.ts";

/** Any agent, as the runtime holds it. */
export type AnyAgent = Agent<z.ZodObject | undefined, Json | undefined>;

/** The tool an agent with an output calls to give its result. No agent tool may take its name. */
export const submitTool = "submit";

/** What a run says to an agent with an output that answered without calling submit. */
export const reminder = `You have not given your result. Call ${submitTool} with it.`;

/** How many submits a run's `accept` refuses before the next one is taken as it is. */
export const maxRefused = 3;

/** How many reminders a run sends before it ends with no result. */
const reminders = 2;

/** The name of an agent's extension: stable, so a run that resumes after a restart finds the agent's code. */
export const extensionName = (agent: AnyAgent) => `agent-${agent.name}`;

/**
 * An agent as one pi extension: its tools, a system prompt section for each middleware that adds to it, and, for an
 * agent with an output, the submit tool and the reminder. It holds no conversation's state: each call reads its
 * conversation's documents and transcript, so it serves every conversation of the agent, also one that resumes in a new
 * process.
 */
export function agentExtension(
  agent: AnyAgent,
  resources: Resources,
  event: ToolEvent,
  started: Started,
  compact: Compact,
  files?: FileStore,
): Extension {
  const { output } = agent;
  const given = toolsOf(agent);
  if (output && given.some((tool) => tool.name === submitTool)) {
    throw new Error(
      `agent "${agent.name}": a tool is named "${submitTool}", which its output needs`,
    );
  }
  const tools = given.map((tool) =>
    toPiTool(tool, agent.middleware ?? [], resources, event, files),
  );
  if (output) tools.push(submit(output, agent.accept));
  return defineExtension({
    name: extensionName(agent),
    tools,
    sections: [
      ...(agent.middleware ?? []).flatMap((middleware) =>
        middleware.systemPrompt ? [sectionOf(middleware)] : [],
      ),
      ...(connectionsOf(agent).some((connection) => connection.whoami)
        ? [identitySection(agent)]
        : []),
    ],
    hooks: [
      start(started),
      ...(output ? [remind] : []),
      ...(agent.middleware ?? []).flatMap((middleware) =>
        middleware.afterModel ? [afterModel(middleware, compact)] : [],
      ),
    ],
  });
}

/**
 * The tools the model is given: the agent's own, then each middleware's, in order. A middleware tool whose name the
 * agent has already is left out, so the agent's own is the one called, such as its sandbox's `read_file`.
 */
export function toolsOf(
  agent: AnyAgent,
): Tool<z.ZodObject, Json | undefined>[] {
  const named = new Set(agent.tools.map((tool) => tool.name));
  return [
    ...agent.tools,
    ...(agent.middleware ?? [])
      .flatMap((middleware) => middleware.tools ?? [])
      .filter((tool) => !named.has(tool.name)),
  ];
}

/** The connections the agent's tools use, each once, in the order its tools name them. */
export function connectionsOf(agent: AnyAgent): Connection[] {
  const byName = new Map<string, Connection>();
  for (const tool of toolsOf(agent)) {
    for (const resource of tool.uses ?? []) {
      if (isConnection(resource)) byName.set(resource.name, resource);
    }
  }
  return [...byName.values()];
}

/** The key of the section that says who the agent acts as in each service. */
export const identityKey = "connections";

/**
 * Who the agent acts for, and who it is logged in as in each of its connections, as the system prompt says it: a shared
 * login is said to be one, so "my" means the caller, never the shared account. Undefined when the run knows none.
 */
export function identityText(
  agent: AnyAgent,
  known: Known | undefined,
): string | undefined {
  if (!known) return undefined;
  const { caller, identities } = known;
  const lines = connectionsOf(agent).flatMap(({ name, owner }) => {
    const who = identities?.[name];
    if (!who) return [];
    const more = [`id ${who.id}`, ...(who.email ? [who.email] : [])];
    const whose =
      owner === "user"
        ? "the login of the person you act for"
        : "a shared login, not the person you act for";
    return [`- ${name}: ${who.name} (${more.join(", ")}): ${whose}`];
  });
  if (lines.length === 0) return undefined;
  const person = caller.name ? `${caller.name} (${caller.id})` : caller.id;
  return [
    `You act for ${person}.`,
    "In these services you are logged in as:",
    ...lines,
  ].join("\n");
}

/** What a run knows of who it acts for and as: its conversation's caller, and its connections' identities. */
type Known = {
  caller: { id: string; name?: string };
  identities: Readonly<Record<string, ServiceIdentity>> | undefined;
};

/** What the conversation's run going on, or its last, knows of who it acts for and as. */
export async function identitiesOf(
  reader: DocumentReader,
  id: ConversationId,
  context: Context,
): Promise<Known | undefined> {
  const kept = await reader.snapshot(ConversationDoc, id, context);
  const runId = (await runGoingOn(reader, id, context)) ?? kept?.runs.at(-1);
  if (!kept || runId === undefined) return undefined;
  const run = await reader.snapshot(RunDoc, id, runId, context);
  return { caller: kept.caller, identities: run?.identities };
}

/**
 * Who the agent acts as in each service, so "me" and "mine" resolve: rendered before each request from the run's
 * document, which its start wrote, never from a login.
 */
function identitySection(agent: AnyAgent): PromptSection {
  return {
    key: identityKey,
    tag: false,
    render: async (input, context) =>
      identityText(
        agent,
        await identitiesOf(input.read, input.conversationId, context),
      ),
  };
}

/**
 * Before each model request of the run going on, by its generation task: keeps what the conversation had spent when
 * the run started, and stops a run a person stopped that a crash let go on.
 */
export type Started = (
  id: ConversationId,
  reader: DocumentReader,
) => Promise<void>;

/** Marks a run's start, before its first model request, so its usage counts from there. */
const start = (started: Started) =>
  hook(GenerationTask, {
    beforeRequest: async (_request, api) => {
      await started(api.conversationId, api);
      return undefined;
    },
  });

/**
 * Compact a conversation, as the runtime's `compact` does: none started while one goes on. Whether it started one.
 */
export type Compact = (
  id: ConversationId,
  instructions: string | undefined,
  context: Context,
) => Promise<boolean>;

/** Whether a compaction of the conversation goes on: asked for, or pi's own. */
export async function compacting(
  reader: DocumentReader,
  id: ConversationId,
  context: Context,
) {
  const live = await reader.snapshot(LiveDoc, id, context);
  return (live?.compactions?.length ?? 0) > 0;
}

/**
 * A middleware's `afterModel`, on pi's `afterResponse`: after each response the model gave, with the context's tokens
 * counted as pi's own compaction threshold counts them. A response that failed or was stopped is not given.
 */
const afterModel = (middleware: Middleware, compact: Compact) =>
  hook(GenerationTask, {
    afterResponse: async (message, api, context) => {
      if (message.stopReason === "error" || message.stopReason === "aborted")
        return;
      await middleware.afterModel?.(
        { contextTokens: calculateContextTokens(message.usage) },
        {
          compacting: await compacting(api, api.conversationId, context),
          compact: async (instructions) => {
            await compact(api.conversationId, instructions, context);
          },
        },
      );
    },
  });

/** The key of a middleware's section of the system prompt. */
export const sectionKey = (middleware: Middleware) =>
  `middleware-${middleware.name}`;

/**
 * A middleware's section of the system prompt: rendered before each request from the state its conversation keeps,
 * never from memory, so a run that resumes renders the same. pi sends it again only when it changes.
 */
function sectionOf(middleware: Middleware): PromptSection {
  return {
    key: sectionKey(middleware),
    tag: false,
    render: async (input, context) => {
      const kept = await input.read.snapshot(
        MiddlewareDoc,
        input.conversationId,
        middleware.name,
        context,
      );
      return middleware.systemPrompt?.(kept?.state ?? null);
    },
  };
}

/** The submit tool: a result that fails the schema throws, and the model gets the error to try again. A good one is kept in the transcript, as the result's details, and ends the run. */
function submit(output: z.ZodObject, accept: AnyAgent["accept"]) {
  // The submits `accept` refused, per run of a conversation, in this process: a restart counts again from none.
  const refused = new Map<string, number>();
  return definePiTool({
    name: submitTool,
    description: "Give your final result. Call it once, when you are done.",
    parameters: jsonSchema(output),
    replay: "safe",
    execute: async (args, api, context) => {
      const result = output.parse(args) as Json;
      if (accept) {
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        const run = `${api.conversationId} ${String(live?.run?.first)}`;
        const times = refused.get(run) ?? 0;
        if (times < maxRefused) {
          const kept = await api.snapshot(
            ConversationDoc,
            api.conversationId,
            context,
          );
          const problems = await accept(result as never, {
            context: kept?.context,
          });
          if (problems.length) {
            refused.set(run, times + 1);
            return {
              output: [
                {
                  type: "text",
                  text: `Not taken. Fix each, then submit again:\n${problems.map((p) => `- ${p}`).join("\n")}`,
                },
              ],
              isError: true,
            };
          }
        }
        refused.delete(run);
      }
      return {
        output: [{ type: "text", text: "Result received." }],
        details: result,
        control: { terminate: true },
      };
    },
  });
}

/**
 * Reminds an agent with an output that answered without submitting, at most `reminders` times per run, counted in the
 * run's own entries: from pi's first entry of the run, so an earlier run's submit or reminders do not count.
 */
const remind = hook(GenerationTask, {
  onYield: async (_answer, api, context) => {
    const live = await api.snapshot(LiveDoc, api.conversationId, context);
    const messages = await messagesOf(api, context, live?.run?.first);
    if (hasResult(messages, submitTool)) return undefined;
    const sent = messages.filter(
      (message) => userText(message) === reminder,
    ).length;
    return sent < reminders
      ? { kind: "continue", continue: reminder }
      : undefined;
  },
});
