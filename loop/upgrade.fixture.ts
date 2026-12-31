/**
 * The agent of the upgrade test (upgrade.test.ts), and the script that made its database, `made-by-0.7.0.sqlite`: a
 * conversation with one run done, and a second that waits on a person's approval. Run by an older version, so it uses
 * only what that version has. To make a database with another version, from a checkout of its tag with this file in it:
 *
 *   npm ci --omit=dev && node loop/upgrade.fixture.ts <sqlite file>
 */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { z } from "zod";
import { defineAgent, defineTool } from "../define/index.ts";
import { humanInTheLoop } from "../middleware/index.ts";
import { openRuntime } from "./index.ts";
import { scripted } from "./scripted.fixture.ts";

export const { faux, models, model } = scripted();

/** The orders that were sent, by this process. */
export const sent: string[] = [];
const find_order = defineTool({
  name: "find_order",
  description: "Find an order.",
  schema: z.object({ number: z.string() }),
  run: ({ number }) => `Order ${number} is packed.`,
});
const send_order = defineTool({
  name: "send_order",
  description: "Send an order.",
  schema: z.object({ number: z.string() }),
  run: ({ number }) => {
    sent.push(number);
    return `Order ${number} is sent.`;
  },
});

export const agent = defineAgent({
  name: "support",
  model,
  instructions: "Answer questions about orders.",
  tools: [find_order, send_order],
  middleware: [humanInTheLoop({ interruptOn: { send_order: true } })],
});

export const options = (runId: string) => ({
  conversation: "customer-7",
  runId,
  caller: { id: "customer-7" },
  attended: true,
});

if (import.meta.main) {
  const runtime = await openRuntime({
    storage: await openNodeSqliteStorage(process.argv[2]!),
    models,
    agents: [agent],
  });
  const calls = (name: string, id: string) =>
    fauxAssistantMessage([fauxToolCall(name, { number: "1042" }, { id })], {
      stopReason: "toolUse",
    });
  faux.setResponses([
    calls("find_order", "find-1"),
    fauxAssistantMessage("It is packed."),
    calls("send_order", "send-1"),
  ]);
  await runtime.run(agent, "Where is order 1042?", options("1"));
  console.log(await runtime.run(agent, "Send it.", options("2")));
  await runtime.close();
}
