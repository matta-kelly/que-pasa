# que-pasa

[![npm](https://img.shields.io/npm/v/@mku1tra/que-pasa)](https://www.npmjs.com/package/@mku1tra/que-pasa) [![license](https://img.shields.io/npm/l/@mku1tra/que-pasa)](LICENSE)

A durable agent harness for TypeScript. You define agents and tools once. que-pasa runs them so that they survive
crashes, wait for people, and are traced. It serves them to chat apps, MCP clients and your own code.

```
defineAgent / defineTool ──► openRuntime ──► createServer ──► HTTP API  (scripts, services, agents)
                             (durable runs,                ──► /chat    (browser chat, AI SDK)
                              on pi-durable storage)       ──► /mcp     (Claude Code, IDEs)
```

It follows LangChain's model: agents, tools, middleware, and LangGraph's threads and runs. It runs on
[pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable), which keeps every step of a run in storage.

## Features

- **Durable runs**: a run killed mid-step goes on from where it stopped when its process starts again. The same run id
  is always the same run, so a retry never runs twice.
- **Conversations**: history across runs. A follow-up is queued, or steered into the run that is going on. A stop
  holds.
- **Human in the loop**: a tool call can stop for a person's approval or for a login, and go on once it is answered.
- **Safe tools**: per-person logins through connections, so a tool gets a client and never a credential. File and
  shell tools run in a sandbox (local or Podman).
- **Middleware**: memory files, skills, approvals and compaction, after LangChain's.
- **Three ways in, on the same runs**: an HTTP API after LangGraph's Agent Server, the Vercel AI SDK's chat protocol,
  and MCP.
- **Tracing**: OpenTelemetry GenAI spans for every run, model request and tool call.

## Install

```sh
npm install @mku1tra/que-pasa zod
```

It needs Node 22.18 or later, and zod 4 (a peer dependency).

## Quick start

```ts
import { createModels } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defineAgent, defineTool } from "@mku1tra/que-pasa/define";
import { openRuntime } from "@mku1tra/que-pasa/loop";
import { z } from "zod";

const findOrder = defineTool({
  name: "find_order",
  description: "Find an order by its number.",
  schema: z.object({ number: z.string() }),
  run: async ({ number }) => orders.get(number),
});

const support = defineAgent({
  name: "support",
  model: "anthropic:claude-sonnet-5-5",
  instructions: "Answer questions about orders.",
  tools: [findOrder],
});

const models = createModels();
models.setProvider(anthropicProvider()); // reads ANTHROPIC_API_KEY

const runtime = await openRuntime({
  storage: await openNodeSqliteStorage("runs.sqlite"),
  models,
  agents: [support],
});

const outcome = await runtime.run(support, "Where is order 1042?", {
  conversation: "customer-7",
  runId: "1",
  caller: { id: "customer-7" },
});
// { status: "done", result: "Order 1042 shipped on ..." }
```

- a model is named `provider:model-id`
- call `runtime.run` again with the same `runId` and it gives back the same result without running again. This is
  true in the same process, or in one started after a crash

## Serve agents

`createServer` puts a deployment's agents on the network. The deployment tells it who is calling and which agents
they get:

```ts
import { serve } from "@hono/node-server";
import { createServer } from "@mku1tra/que-pasa/server";

const server = createServer({
  runtime,
  authenticate: (request) => callerOf(request), // undefined answers 401
  agentsFor: (caller) => agentsOf(caller),
});
serve({ fetch: server.fetch, port: 8080 });
```

Every way in shares the same runs, conversations and checks:

| Way in | For | Path |
| --- | --- | --- |
| HTTP API | scripts, services, other agents | `/agents`, `/conversations`, `/conversations/{id}/runs/wait` and more, after LangGraph's Agent Server. The routes are in `server/server.ts` |
| Chat | a browser chat on `useChat`, assistant-ui or AI Elements: streaming, approvals, resume after reload, stop | `/chat` |
| MCP | Claude Code, IDEs and other MCP clients. Each agent is a tool | `/mcp` |

`GET /ok` answers `{ "ok": true }`, for a health check.

A React chat needs only the endpoint:

```tsx
const chat = useChat<ChatMessage>({
  transport: new DefaultChatTransport({ api: "/chat", body: { agent: "support" } }),
  sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
});
```

## Packages

Each import is one folder. Its full list of exports is in its `index.ts`.

| Import | What it holds |
| --- | --- |
| `@mku1tra/que-pasa/define` | `defineAgent`, `defineTool`, `defineConnection`, `defineResource`, `defineMiddleware` |
| `@mku1tra/que-pasa/loop` | `openRuntime`: runs, conversations, stops, reads |
| `@mku1tra/que-pasa/middleware` | `memory`, `skills`, `humanInTheLoop`, `compaction` |
| `@mku1tra/que-pasa/sandbox` | file and shell tools, the `local` and `podman` backends, views |
| `@mku1tra/que-pasa/files` | the store for the images that tools make: in memory, in a folder, or S3-compatible |
| `@mku1tra/que-pasa/server` | `createServer`: the HTTP API, chat and MCP |

## Documentation

The design notes live beside the code:

| Note | Covers |
| --- | --- |
| [Overview](que-pasa.md) | what que-pasa is, and how its parts fit |
| [The loop](loop/que-pasa-loop.md) | conversations, runs, interrupts, crash recovery, and the invariants each test holds |
| [Tools](define/define-tool.md) | resources, connections and logins, approvals |
| [Middleware](middleware/que-pasa-middleware.md) | memory, skills, approvals, compaction |
| [Sandbox](sandbox/que-pasa-sandbox.md) | the backends, and what the wall of each one stops |
| [Files](files/que-pasa-files.md) | where the images that tools make are kept, and how they are served |
| [Server](server/que-pasa-server.md) | the HTTP API, refusals, long runs |
| [Chat](server/chat/que-pasa-chat.md), [MCP](server/mcp/que-pasa-mcp.md) | the two other surfaces |

## Development

The toolchain runs in a workspace that [crate](https://github.com/matta-kelly/crate) makes from `crate.toml`. The host
needs only `just`, `podman` and `crate`.

| Command | Does |
| --- | --- |
| `just up` | makes or starts the workspace |
| `just check` | `scripts/check.sh`: the four steps below. Each one runs even when one before it failed |
| `just run just format` | Prettier, and shfmt for the shell scripts |
| `just run just lint` | Oxlint, and shellcheck for the shell scripts |
| `just run just types` | the TypeScript compiler |
| `just run just test` | Vitest, then each export of the packed tarball |
| `just run <command>` | runs a command in the workspace, for example `just run npm install <package>` |
| `just down` | removes the workspace |

- a change lands on `main` through crate's merge queue, which runs the same `scripts/check.sh`
- a change to Markdown files only skips the check (Prettier skips Markdown too)

### Releases

Versions follow Conventional Commits. On each move of `main`, crate (`ship = "npm"`):

1. makes a version tag from the commit types
2. packs the package in the check that passed it (`npm pack`, whose `prepack` builds `dist/`)
3. puts the tarball on the tag's GitHub release, and publishes the release

The `publish` workflow (`.github/workflows/publish.yml`) then puts that tarball on npm by trusted publishing, with
provenance and no token. It runs no checkout, install, build or check.

## License

[MIT](LICENSE)
