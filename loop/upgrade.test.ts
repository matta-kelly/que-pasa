import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRuntime, type Runtime } from "./index.ts";
import { resultOf } from "./scripted.fixture.ts";
import { agent, faux, models, options, sent } from "./upgrade.fixture.ts";

let dir = "";
let runtime: Runtime;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "que-pasa-upgrade-"));
  const file = join(dir, "runs.sqlite");
  copyFileSync(new URL("./made-by-0.7.0.sqlite", import.meta.url), file);
  runtime = await openRuntime({
    storage: await openNodeSqliteStorage(file),
    models,
    agents: [agent],
  });
});
afterEach(async () => {
  await runtime.close();
  rmSync(dir, { recursive: true, force: true });
});

/** What a person reads of a message: its text, or the tools it calls. */
const textOf = ({ content }: Message) =>
  typeof content === "string"
    ? content
    : content
        .map((part) =>
          part.type === "text"
            ? part.text
            : part.type === "toolCall"
              ? `[${part.name}]`
              : "",
        )
        .join("");

describe("a database made by version 0.7.0", () => {
  it("goes on in this version: a finished run keeps its answer, a waiting one takes its approval, and a new one knows both", async () => {
    // The finished run: its answer again, with no model call.
    faux.setResponses([]);
    expect(
      resultOf(await runtime.run(agent, "Where is order 1042?", options("1"))),
    ).toBe("It is packed.");

    // The waiting run: still waiting, and nothing is sent before the person says yes.
    expect(await runtime.runOf("customer-7", "2")).toMatchObject({
      status: "interrupted",
    });
    expect(sent).toEqual([]);
    faux.setResponses([fauxAssistantMessage("It is sent.")]);
    const approved = await runtime.run(
      agent,
      { resume: { "send-1:human-in-the-loop:0": { type: "approve" } } },
      options("2"),
    );
    expect(resultOf(approved)).toBe("It is sent.");
    expect(sent).toEqual(["1042"]);

    // A new run: the model gets the whole conversation.
    let seen: string[] = [];
    faux.setResponses([
      ({ messages }: { messages: Message[] }) => {
        seen = messages.filter((m) => m.role !== "system").map(textOf);
        return fauxAssistantMessage("You are welcome.");
      },
    ]);
    expect(resultOf(await runtime.run(agent, "Thank you.", options("3")))).toBe(
      "You are welcome.",
    );
    expect(seen).toEqual([
      "Where is order 1042?",
      "[find_order]",
      "Order 1042 is packed.",
      "It is packed.",
      "Send it.",
      "[send_order]",
      "Order 1042 is sent.",
      "It is sent.",
      "Thank you.",
    ]);
  });
});
