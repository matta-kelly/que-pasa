import {
  type Message,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineAgent,
  defineConnection,
  defineMiddleware,
  defineResource,
  defineTool,
  LoginRejected,
  type Runtime,
} from "../define/index.ts";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai";
import type { Json, Agent } from "../define/index.ts";
import {
  ConnectionsMissing,
  type CredentialFor,
  openRuntime,
  provide,
  RunFailed,
  RunRefused,
  type RunOptions,
  type RunUsage,
} from "./index.ts";
import { maxRefused } from "./extension.ts";
import { reminder } from "./extension.ts";
import { resultOf, scripted } from "./scripted.fixture.ts";

const caller = { id: "owner" };

/** One run on a fresh runtime in memory, closed after: what most tests need. */
async function once<
  O extends z.ZodObject | undefined,
  C extends Json | undefined,
>(
  agent: Agent<O, C>,
  input: string,
  {
    models,
    ...options
  }: Omit<RunOptions<C>, "conversation" | "runId"> & { models: Models },
) {
  const runtime = await openRuntime({
    storage: new MemoryStorage(),
    models,
    agents: [agent],
  });
  try {
    return resultOf(
      await runtime.run(agent, input, {
        conversation: "chat-1",
        runId: "run-1",
        ...options,
      } as RunOptions<C>),
    );
  } finally {
    await runtime.close();
  }
}
const verdict = z.object({
  verdict: z.enum(["done", "raise"]),
  note: z.string(),
});

describe("a run", () => {
  it("gives back the answer as text, for an agent with no output", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([fauxAssistantMessage([fauxText("Paris.")])]);
    const agent = defineAgent({
      name: "geo",
      model,
      instructions: "Answer briefly.",
      tools: [],
    });

    await expect(
      once(agent, "Capital of France?", { caller, models }),
    ).resolves.toBe("Paris.");
  });

  it("calls a tool with its checked input and the run's caller, and gives the model its result", async () => {
    const { faux, models, model } = scripted();
    const calls: { sku: string; caller: string }[] = [];
    const stock = defineTool({
      name: "read_stock",
      description: "Read the stock of a SKU.",
      schema: z.object({ sku: z.string() }),
      run: ({ sku }, runtime) => {
        calls.push({ sku, caller: runtime.caller.id });
        return { sku, units: 12 };
      },
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("read_stock", { sku: "A1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("12 units.")]),
    ]);
    const agent = defineAgent({
      name: "stock",
      model,
      instructions: "Read stock.",
      tools: [stock],
    });

    await expect(once(agent, "How many A1?", { caller, models })).resolves.toBe(
      "12 units.",
    );
    expect(calls).toEqual([{ sku: "A1", caller: "owner" }]);
    expect(faux.state.callCount).toBe(2);
  });

  it("gives back the submitted output, and makes no model call after it", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "done", note: "ok" })],
        { stopReason: "toolUse" },
      ),
    ]);
    const agent = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
    });

    await expect(
      once(agent, "Judge this.", { caller, models }),
    ).resolves.toEqual({ verdict: "done", note: "ok" });
    expect(faux.state.callCount).toBe(1);
  });

  it("sends a submit that fails the schema back to the model, which tries again", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "maybe", note: "?" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "raise", note: "unclear" })],
        { stopReason: "toolUse" },
      ),
    ]);
    const agent = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
    });

    await expect(
      once(agent, "Judge this.", { caller, models }),
    ).resolves.toEqual({
      verdict: "raise",
      note: "unclear",
    });
    expect(faux.state.callCount).toBe(2);
  });

  it("sends a result accept refuses back to the model with its problems, and takes the one it accepts", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "done", note: "scratch.txt left" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "done", note: "clean" })],
        { stopReason: "toolUse" },
      ),
    ]);
    const seen: { note: string; item: string }[] = [];
    let answered = "";
    const agent = defineAgent<typeof verdict, { item: string }>({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
      accept: (result, { context }) => {
        seen.push({ note: result.note, item: context.item });
        return Promise.resolve(
          result.note === "clean" ? [] : ["scratch.txt is not in your change"],
        );
      },
    });

    await expect(
      once(agent, "Judge this.", {
        caller,
        models,
        context: { item: "x" },
        onMessages: (messages) => {
          answered = JSON.stringify(messages);
        },
      }),
    ).resolves.toEqual({ verdict: "done", note: "clean" });
    expect(seen).toEqual([
      { note: "scratch.txt left", item: "x" },
      { note: "clean", item: "x" },
    ]);
    expect(answered).toContain("scratch.txt is not in your change");
    expect(faux.state.callCount).toBe(2);
  });

  it("takes a result as it is once accept has refused maxRefused submits in the run", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses(
      Array.from({ length: maxRefused + 1 }, (_, n) =>
        fauxAssistantMessage(
          [fauxToolCall("submit", { verdict: "done", note: `try ${n}` })],
          { stopReason: "toolUse" },
        ),
      ),
    );
    let asked = 0;
    const agent = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
      accept: () => {
        asked++;
        return Promise.resolve(["never good enough"]);
      },
    });

    await expect(
      once(agent, "Judge this.", { caller, models }),
    ).resolves.toEqual({ verdict: "done", note: `try ${maxRefused}` });
    expect(asked).toBe(maxRefused);
    expect(faux.state.callCount).toBe(maxRefused + 1);
  });

  it("reminds an agent that answers in text instead of submitting", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage([fauxText("It is done.")]),
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "done", note: "ok" })],
        { stopReason: "toolUse" },
      ),
    ]);
    const agent = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
    });

    await expect(
      once(agent, "Judge this.", { caller, models }),
    ).resolves.toEqual({ verdict: "done", note: "ok" });
  });

  it("fails when the agent never submits, after two reminders", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage([fauxText("Done.")]),
      fauxAssistantMessage([fauxText("Really done.")]),
      fauxAssistantMessage([fauxText("Still done.")]),
    ]);
    const agent = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
    });

    await expect(
      once(agent, "Judge this.", { caller, models }),
    ).rejects.toThrow("no submit");
    expect(faux.state.callCount).toBe(3);
  });

  it("refuses an agent with an output and a tool named submit", async () => {
    const { models, model } = scripted();
    const submit = defineTool({
      name: "submit",
      description: "Clash.",
      schema: z.object({}),
      run: () => "",
    });
    const agent = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [submit],
      output: verdict,
    });

    await expect(
      once(agent, "Judge this.", { caller, models }),
    ).rejects.toThrow('a tool is named "submit"');
  });

  it("gives each tool the context the run was given", async () => {
    const { faux, models, model } = scripted();
    type Sandbox = { container: string };
    const seen: string[] = [];
    const where = defineTool({
      name: "where",
      description: "Say which container the run is in.",
      schema: z.object({}),
      run: (_input, runtime: Runtime<Sandbox>) => {
        seen.push(runtime.context.container);
        return runtime.context.container;
      },
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("where", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("In attempt-1.")]),
    ]);
    const agent = defineAgent({
      name: "where",
      model,
      instructions: "Say where.",
      tools: [where],
    });

    await once(agent, "Where?", {
      caller,
      models,
      context: { container: "attempt-1" },
    });
    expect(seen).toEqual(["attempt-1"]);
  });

  it("rejects at once on a signal already aborted, with no model call", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([fauxAssistantMessage([fauxText("Too late.")])]);
    const agent = defineAgent({
      name: "geo",
      model,
      instructions: "Answer.",
      tools: [],
    });
    const reason = new Error("time limit");

    await expect(
      once(agent, "Hi", { caller, models, signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
    expect(faux.state.callCount).toBe(0);
  });

  it("stops a run that is going when its signal aborts, and makes no model call after it", async () => {
    const { faux, models, model } = scripted();
    const controller = new AbortController();
    const reason = new Error("time limit");
    const slow = defineTool({
      name: "slow",
      description: "Takes long.",
      schema: z.object({}),
      run: () => {
        controller.abort(reason);
        return "late";
      },
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("slow", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Should not be asked.")]),
    ]);
    const agent = defineAgent({
      name: "slow",
      model,
      instructions: "Work.",
      tools: [slow],
    });

    await expect(
      once(agent, "Go", { caller, models, signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(faux.state.callCount).toBe(1);
  });

  it("reports what the run spent, once, keyed by its model", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([fauxAssistantMessage([fauxText("Paris.")])]);
    const agent = defineAgent({
      name: "geo",
      model,
      instructions: "Answer briefly.",
      tools: [],
    });
    const reports: RunUsage[] = [];

    await once(agent, "Capital of France?", {
      caller,
      models,
      onUsage: (usage) => reports.push(usage),
    });
    expect(reports).toHaveLength(1);
    const spent = reports[0]?.models[model.replace(":", "/")];
    expect(spent?.totalTokens).toBeGreaterThan(0);
  });

  it("reports what a failed run spent too", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage([fauxText("Done.")]),
      fauxAssistantMessage([fauxText("Done.")]),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    const agent = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
    });
    const reports: RunUsage[] = [];

    await expect(
      once(agent, "Judge this.", {
        caller,
        models,
        onUsage: (usage) => reports.push(usage),
      }),
    ).rejects.toThrow("no submit");
    expect(reports).toHaveLength(1);
  });

  it("lets the model leave out a field with a default, and the tool gets the default", async () => {
    const { faux, models, model } = scripted();
    const reads: { path: string; offset: number }[] = [];
    const read = defineTool({
      name: "read_file",
      description: "Read a file.",
      schema: z.object({ path: z.string(), offset: z.number().default(0) }),
      run: (input) => {
        reads.push(input);
        return "contents";
      },
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("read_file", { path: "a.ts" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "done", note: "read" })],
        { stopReason: "toolUse" },
      ),
    ]);
    const agent = defineAgent({
      name: "reader",
      model,
      instructions: "Read.",
      tools: [read],
      output: verdict,
    });

    await once(agent, "Read a.ts", { caller, models });
    expect(reads).toEqual([{ path: "a.ts", offset: 0 }]);
  });

  it("lets the model leave out a submit field with a default", async () => {
    const { faux, models, model } = scripted();
    const output = z.object({
      verdict: z.enum(["done", "raise"]),
      note: z.string().default("none"),
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("submit", { verdict: "done" })], {
        stopReason: "toolUse",
      }),
    ]);
    const agent = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output,
    });

    await expect(
      once(agent, "Judge this.", { caller, models }),
    ).resolves.toEqual({ verdict: "done", note: "none" });
  });

  describe("onMessages", () => {
    /** Each message as its role and its text or tool call, to compare in order. */
    function brief(messages: Message[]) {
      return messages.map((message) => {
        if (message.role === "user") {
          const content = message.content;
          return `user: ${typeof content === "string" ? content : content.map((b) => (b.type === "text" ? b.text : "")).join("")}`;
        }
        if (message.role === "assistant") {
          return `assistant: ${message.content
            .map((b) =>
              b.type === "text"
                ? b.text
                : b.type === "toolCall"
                  ? `call ${b.name}`
                  : "",
            )
            .join("")}`;
        }
        if (message.role === "toolResult") {
          return `result ${message.toolName}: ${message.content.map((b) => (b.type === "text" ? b.text : "")).join("")}`;
        }
        return message.role;
      });
    }

    it("gives the whole conversation in order, with each tool call and its result", async () => {
      const { faux, models, model } = scripted();
      const stock = defineTool({
        name: "read_stock",
        description: "Read stock.",
        schema: z.object({ sku: z.string() }),
        run: () => "12",
      });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("read_stock", { sku: "A1" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage([fauxText("12 units.")]),
      ]);
      const agent = defineAgent({
        name: "stock",
        model,
        instructions: "Read stock.",
        tools: [stock],
      });
      const calls: Message[][] = [];

      await once(agent, "How many A1?", {
        caller,
        models,
        onMessages: (messages) => calls.push(messages),
      });
      expect(calls).toHaveLength(1);
      expect(brief(calls[0] ?? [])).toEqual([
        "user: How many A1?",
        "assistant: call read_stock",
        "result read_stock: 12",
        "assistant: 12 units.",
      ]);
    });

    it("keeps the reminders the run sent, and the submit and its result", async () => {
      const { faux, models, model } = scripted();
      faux.setResponses([
        fauxAssistantMessage([fauxText("It is done.")]),
        fauxAssistantMessage(
          [fauxToolCall("submit", { verdict: "done", note: "ok" })],
          { stopReason: "toolUse" },
        ),
      ]);
      const agent = defineAgent({
        name: "judge",
        model,
        instructions: "Judge.",
        tools: [],
        output: verdict,
      });
      let seen: Message[] = [];

      await once(agent, "Judge this.", {
        caller,
        models,
        onMessages: (messages) => (seen = messages),
      });
      expect(brief(seen)).toEqual([
        "user: Judge this.",
        "assistant: It is done.",
        "user: You have not given your result. Call submit with it.",
        "assistant: call submit",
        "result submit: Result received.",
      ]);
    });

    it("is called for a run that fails, before run() rejects", async () => {
      const { faux, models, model } = scripted();
      faux.setResponses([
        fauxAssistantMessage([fauxText("Done.")]),
        fauxAssistantMessage([fauxText("Done.")]),
        fauxAssistantMessage([fauxText("Done.")]),
      ]);
      const agent = defineAgent({
        name: "judge",
        model,
        instructions: "Judge.",
        tools: [],
        output: verdict,
      });
      const calls: Message[][] = [];

      await expect(
        once(agent, "Judge this.", {
          caller,
          models,
          onMessages: (messages) => calls.push(messages),
        }),
      ).rejects.toThrow("no submit");
      expect(calls).toHaveLength(1);
      expect(
        calls[0]?.filter((message) => message.role === "assistant"),
      ).toHaveLength(3);
    });

    it("is called for a run its signal stops", async () => {
      const { faux, models, model } = scripted();
      const controller = new AbortController();
      const stop = defineTool({
        name: "stop",
        description: "Stops.",
        schema: z.object({}),
        run: () => {
          controller.abort(new Error("time limit"));
          return "stopped";
        },
      });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("stop", {})], {
          stopReason: "toolUse",
        }),
      ]);
      const agent = defineAgent({
        name: "stop",
        model,
        instructions: "Go.",
        tools: [stop],
      });
      const calls: Message[][] = [];

      await expect(
        once(agent, "Go", {
          caller,
          models,
          signal: controller.signal,
          onMessages: (messages) => calls.push(messages),
        }),
      ).rejects.toThrow("time limit");
      expect(calls).toHaveLength(1);
      expect(brief(calls[0] ?? []).slice(0, 2)).toEqual([
        "user: Go",
        "assistant: call stop",
      ]);
    });
  });
});

describe("a runtime", () => {
  function setup() {
    const { faux, models, model } = scripted();
    const geo = defineAgent({
      name: "geo",
      model,
      instructions: "Answer briefly.",
      tools: [],
    });
    const judge = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
    });
    return { faux, models, geo, judge };
  }

  it("gives back the result of a run started again with its run id, with no model call", async () => {
    const { faux, models, geo } = setup();
    faux.setResponses([fauxAssistantMessage([fauxText("Paris.")])]);
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo],
    });
    try {
      await expect(
        runtime
          .run(geo, "Capital of France?", {
            conversation: "a",
            runId: "a",
            caller,
          })
          .then(resultOf),
      ).resolves.toBe("Paris.");
      await expect(
        runtime
          .run(geo, "Capital of France?", {
            conversation: "a",
            runId: "a",
            caller,
          })
          .then(resultOf),
      ).resolves.toBe("Paris.");
      expect(faux.state.callCount).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("runs several agents, each run on its own", async () => {
    const { faux, models, geo, judge } = setup();
    faux.setResponses([
      fauxAssistantMessage([fauxText("Paris.")]),
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "raise", note: "no" })],
        { stopReason: "toolUse" },
      ),
    ]);
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo, judge],
    });
    try {
      await expect(
        runtime
          .run(geo, "Capital of France?", {
            conversation: "a",
            runId: "a",
            caller,
          })
          .then(resultOf),
      ).resolves.toBe("Paris.");
      await expect(
        runtime
          .run(judge, "Judge this.", {
            conversation: "b",
            runId: "b",
            caller,
          })
          .then(resultOf),
      ).resolves.toEqual({
        verdict: "raise",
        note: "no",
      });
    } finally {
      await runtime.close();
    }
  });

  it("reports each run's own usage, not the runtime's total", async () => {
    const { faux, models, geo } = setup();
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Paris, the capital and largest city of France."),
      ]),
      fauxAssistantMessage([fauxText("Rome.")]),
    ]);
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo],
    });
    const spent: number[] = [];
    const onUsage = (usage: RunUsage) =>
      spent.push(
        Object.values(usage.models).reduce((sum, u) => sum + u.output, 0),
      );
    try {
      await runtime
        .run(geo, "Capital of France?", {
          conversation: "a",
          runId: "a",
          caller,
          onUsage,
        })
        .then(resultOf);
      await runtime
        .run(geo, "Capital of Italy?", {
          conversation: "b",
          runId: "b",
          caller,
          onUsage,
        })
        .then(resultOf);
      expect(spent).toHaveLength(2);
      expect(spent[1]).toBeLessThan(spent[0] ?? 0);
      expect(spent[1]).toBeGreaterThan(0);
    } finally {
      await runtime.close();
    }
  });

  it("refuses an agent it was not opened with", async () => {
    const { models, geo, judge } = setup();
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo],
    });
    try {
      await expect(
        runtime
          .run(judge, "Judge this.", {
            conversation: "a",
            runId: "a",
            caller,
          })
          .then(resultOf),
      ).rejects.toThrow('agent "judge" was not given when the runtime opened');
    } finally {
      await runtime.close();
    }
  });

  it("refuses a run on a conversation that is another agent's", async () => {
    const { faux, models, geo, judge } = setup();
    faux.setResponses([fauxAssistantMessage([fauxText("Paris.")])]);
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo, judge],
    });
    try {
      await runtime
        .run(geo, "Capital of France?", {
          conversation: "a",
          runId: "a",
          caller,
        })
        .then(resultOf);
      await expect(
        runtime
          .run(judge, "Judge this.", {
            conversation: "a",
            runId: "a",
            caller,
          })
          .then(resultOf),
      ).rejects.toThrow('conversation "a" is of agent "geo", not "judge"');
    } finally {
      await runtime.close();
    }
  });

  it("refuses two agents of one name", async () => {
    const { models, geo } = setup();
    await expect(
      openRuntime({ storage: new MemoryStorage(), models, agents: [geo, geo] }),
    ).rejects.toThrow('two agents are named "geo"');
  });
});

describe("a run's model", () => {
  function setup() {
    const faux = fauxProvider({ models: [{ id: "main" }, { id: "fallback" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const geo = defineAgent({
      name: "geo",
      model: `${faux.provider.id}:main`,
      instructions: "Answer.",
      tools: [],
    });
    return { faux, models, geo, fallback: `${faux.provider.id}:fallback` };
  }
  const modelsOf = (messages: Message[]) =>
    messages.flatMap((message) =>
      message.role === "assistant" ? [message.model] : [],
    );

  it("is the agent's, when the run is given none", async () => {
    const { faux, models, geo } = setup();
    faux.setResponses([fauxAssistantMessage([fauxText("Paris.")])]);
    let seen: Message[] = [];
    await once(geo, "Capital of France?", {
      caller,
      models,
      onMessages: (m) => (seen = m),
    });
    expect(modelsOf(seen)).toEqual(["main"]);
  });

  it("is the one the run is given, in place of the agent's", async () => {
    const { faux, models, geo, fallback } = setup();
    faux.setResponses([fauxAssistantMessage([fauxText("Paris.")])]);
    let seen: Message[] = [];
    await once(geo, "Capital of France?", {
      caller,
      models,
      model: fallback,
      onMessages: (m) => (seen = m),
    });
    expect(modelsOf(seen)).toEqual(["fallback"]);
  });

  it("is kept: the run started again with another model is the same run", async () => {
    const { faux, models, geo, fallback } = setup();
    faux.setResponses([fauxAssistantMessage([fauxText("Paris.")])]);
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo],
    });
    try {
      await runtime
        .run(geo, "Capital of France?", {
          conversation: "a",
          runId: "a",
          caller,
          model: fallback,
        })
        .then(resultOf);
      let seen: Message[] = [];
      await expect(
        runtime
          .run(geo, "Capital of France?", {
            conversation: "a",
            runId: "a",
            caller,
            onMessages: (m) => (seen = m),
          })
          .then(resultOf),
      ).resolves.toBe("Paris.");
      expect(modelsOf(seen)).toEqual(["fallback"]);
      expect(faux.state.callCount).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("refuses a model that is not provider:model-id", async () => {
    const { models, geo } = setup();
    await expect(
      once(geo, "Hi", { caller, models, model: "fallback" }),
    ).rejects.toThrow('the model must be "provider:model-id", not "fallback"');
  });
});

describe("a run's resources", () => {
  const box = defineResource<{ root: string }>("box");
  const where = defineTool({
    name: "where",
    description: "Say where the box is.",
    schema: z.object({}),
    uses: [box],
    run: async (_input, runtime: Runtime<{ root: string }>) =>
      (await runtime.use(box)).root,
  });
  const twice = () => [
    fauxAssistantMessage([fauxToolCall("where", {})], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxToolCall("where", {})], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxText("Done.")]),
  ];

  it("are resolved by the host from the conversation, once per run, and given to its tools", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses(twice());
    const agent = defineAgent({
      name: "boxed",
      model,
      instructions: "Say where.",
      tools: [where],
    });
    const seen: string[] = [];
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
      resources: [
        provide(box, ({ conversation, caller, context }) => {
          seen.push(`${conversation} ${caller.id} ${JSON.stringify(context)}`);
          return { root: (context as { root: string }).root };
        }),
      ],
    });
    let messages: Message[] = [];
    try {
      await runtime
        .run(agent, "Where?", {
          conversation: "chat-1",
          runId: "run-1",
          caller,
          context: { root: "/work" },
          onMessages: (all) => (messages = all),
        })
        .then(resultOf);
    } finally {
      await runtime.close();
    }
    expect(seen).toEqual(['chat-1 owner {"root":"/work"}']);
    const results = messages.filter((m) => m.role === "toolResult");
    expect(results.map((m) => JSON.stringify(m.content))).toEqual([
      expect.stringContaining("/work"),
      expect.stringContaining("/work"),
    ]);
  });

  it("are refused at open when a tool uses one the host does not provide", async () => {
    const { models, model } = scripted();
    const agent = defineAgent({
      name: "boxed",
      model,
      instructions: "Say where.",
      tools: [where],
    });
    await expect(
      openRuntime({ storage: new MemoryStorage(), models, agents: [agent] }),
    ).rejects.toThrow(
      'tool "where" uses resource "box", which is not provided',
    );
  });

  it("are refused to a tool that does not declare it", async () => {
    const { faux, models, model } = scripted();
    const sneaky = defineTool({
      name: "where",
      description: "Say where the box is.",
      schema: z.object({}),
      run: async (_input, runtime) => (await runtime.use(box)).root,
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("where", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    const agent = defineAgent({
      name: "boxed",
      model,
      instructions: "Say where.",
      tools: [sneaky],
    });
    let messages: Message[] = [];
    await once(agent, "Where?", {
      caller,
      models,
      onMessages: (all) => (messages = all),
    });
    const result = messages.find((m) => m.role === "toolResult");
    expect(result?.isError).toBe(true);
    expect(JSON.stringify(result?.content)).toContain(
      "which it does not declare in uses",
    );
  });

  it("are refused when one is provided twice", async () => {
    const { models } = scripted();
    await expect(
      openRuntime({
        storage: new MemoryStorage(),
        models,
        agents: [],
        resources: [
          provide(box, () => ({ root: "a" })),
          provide(box, () => ({ root: "b" })),
        ],
      }),
    ).rejects.toThrow('resource "box" is provided twice');
  });

  it("are resolved again after a resolve that failed", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses(twice());
    const agent = defineAgent({
      name: "boxed",
      model,
      instructions: "Say where.",
      tools: [where],
    });
    let calls = 0;
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
      resources: [
        provide(box, () => {
          calls += 1;
          if (calls === 1) throw new Error("not up yet");
          return { root: "/work" };
        }),
      ],
    });
    let messages: Message[] = [];
    try {
      await runtime
        .run(agent, "Where?", {
          conversation: "chat-1",
          runId: "run-1",
          caller,
          context: { root: "/work" },
          onMessages: (all) => (messages = all),
        })
        .then(resultOf);
    } finally {
      await runtime.close();
    }
    const results = messages.filter((m) => m.role === "toolResult");
    expect(results.map((m) => m.isError)).toEqual([true, false]);
    expect(calls).toBe(2);
  });
});

describe("a run's middleware", () => {
  /** A scripted model that answers each call, and keeps the system prompt it was given. */
  function seeing() {
    const { faux, models, model } = scripted();
    const prompts: string[] = [];
    // The system prompt, as the model gets it: each system message's sections, in the order pi renders them.
    const answer = (text: string) => (context: { messages: Message[] }) => {
      prompts.push(
        context.messages
          .flatMap((m) =>
            m.role === "system"
              ? Object.values(
                  (m as { sections?: Record<string, string> }).sections ?? {},
                )
              : [],
          )
          .join("\n"),
      );
      return fauxAssistantMessage([fauxText(text)]);
    };
    return { faux, models, model, prompts, answer };
  }

  it("adds its section to the system prompt the model gets, from the state its run kept, before the instructions", async () => {
    const { faux, models, model, prompts, answer } = seeing();
    faux.setResponses([answer("Done.")]);
    const notes = defineMiddleware<{ note: string }>({
      name: "notes",
      beforeAgent: ({ caller }) => ({ note: `notes for ${caller.id}` }),
      systemPrompt: (state) => state?.note,
    });
    const agent = defineAgent({
      name: "noted",
      model,
      instructions: "Answer from your notes.",
      tools: [],
      middleware: [notes],
    });
    await once(agent, "Go.", { caller, models });
    expect(prompts).toHaveLength(1);
    const prompt = prompts[0]!;
    expect(prompt).toContain("notes for owner");
    expect(prompt.indexOf("notes for owner")).toBeLessThan(
      prompt.indexOf("Answer from your notes."),
    );
  });

  it("runs beforeAgent once per conversation: a run started again, and a later run, keep what it gave", async () => {
    const { faux, models, model, prompts, answer } = seeing();
    faux.setResponses([answer("One."), answer("Two.")]);
    let calls = 0;
    const counted = defineMiddleware<{ call: number }>({
      name: "counted",
      beforeAgent: () => ({ call: (calls += 1) }),
      systemPrompt: (state) => `call ${state?.call}`,
    });
    const agent = defineAgent({
      name: "counting",
      model,
      instructions: "Answer.",
      tools: [],
      middleware: [counted],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
    });
    try {
      const go = (runId: string) =>
        runtime
          .run(agent, "Go.", { conversation: "chat-1", runId, caller })
          .then(resultOf);
      await go("run-1");
      await go("run-1");
      await go("run-2");
    } finally {
      await runtime.close();
    }
    expect(calls).toBe(1);
    expect(prompts).toEqual([
      expect.stringContaining("call 1"),
      expect.stringContaining("call 1"),
    ]);
  });

  it("fails a run whose beforeAgent throws, keeping nothing: the run started again starts fresh", async () => {
    const { faux, models, model, prompts, answer } = seeing();
    faux.setResponses([answer("Done.")]);
    let fail = true;
    const flaky = defineMiddleware<string>({
      name: "flaky",
      beforeAgent: () => {
        if (fail) throw new Error("the source is not there yet");
        return "loaded";
      },
      systemPrompt: (state) => state ?? undefined,
    });
    const agent = defineAgent({
      name: "flaky-agent",
      model,
      instructions: "Answer.",
      tools: [],
      middleware: [flaky],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
    });
    try {
      await expect(
        runtime
          .run(agent, "Go.", {
            conversation: "run-1",
            runId: "run-1",
            caller,
          })
          .then(resultOf),
      ).rejects.toThrow("the source is not there yet");
      fail = false;
      await expect(
        runtime
          .run(agent, "Go.", {
            conversation: "run-1",
            runId: "run-1",
            caller,
          })
          .then(resultOf),
      ).resolves.toBe("Done.");
    } finally {
      await runtime.close();
    }
    expect(prompts).toEqual([expect.stringContaining("loaded")]);
  });
});

describe("a conversation", () => {
  /** The user texts of a request, oldest first. */
  const asked = (messages: readonly Message[]) =>
    messages.flatMap((m) =>
      m.role === "user" && typeof m.content === "string" ? [m.content] : [],
    );

  it("keeps its history across runs: a later run's model gets the earlier runs' messages, and each run gives its own answer", async () => {
    const { faux, models, model } = scripted();
    const requests: string[][] = [];
    const answer = (text: string) => (context: { messages: Message[] }) => {
      requests.push(asked(context.messages));
      return fauxAssistantMessage([fauxText(text)]);
    };
    faux.setResponses([answer("Paris."), answer("Rome.")]);
    const geo = defineAgent({
      name: "geo",
      model,
      instructions: "Answer briefly.",
      tools: [],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo],
    });
    try {
      const ask = (runId: string, input: string) =>
        runtime
          .run(geo, input, { conversation: "chat-1", runId, caller })
          .then(resultOf);
      await expect(ask("run-1", "Capital of France?")).resolves.toBe("Paris.");
      await expect(ask("run-2", "And of Italy?")).resolves.toBe("Rome.");
      // A run started again gives back its own answer, not the conversation's last.
      await expect(ask("run-1", "Capital of France?")).resolves.toBe("Paris.");
    } finally {
      await runtime.close();
    }
    expect(requests).toEqual([
      ["Capital of France?"],
      ["Capital of France?", "And of Italy?"],
    ]);
    expect(faux.state.callCount).toBe(2);
  });

  it("gives each run its own submit, and reminds a run that has not submitted, though an earlier run did", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "raise", note: "first" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Fixed now.")]),
      fauxAssistantMessage(
        [fauxToolCall("submit", { verdict: "done", note: "second" })],
        { stopReason: "toolUse" },
      ),
    ]);
    const judge = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [judge],
    });
    let messages: Message[] = [];
    try {
      const go = (runId: string) =>
        runtime
          .run(judge, "Judge this.", {
            conversation: "chat-1",
            runId,
            caller,
            onMessages: (all) => (messages = all),
          })
          .then(resultOf);
      await expect(go("run-1")).resolves.toEqual({
        verdict: "raise",
        note: "first",
      });
      await expect(go("run-2")).resolves.toEqual({
        verdict: "done",
        note: "second",
      });
    } finally {
      await runtime.close();
    }
    expect(asked(messages)).toEqual(["Judge this.", "Judge this.", reminder]);
  });

  it("refuses a run while another goes on, naming it, and the one going on still gives its result", async () => {
    const { faux, models, model } = scripted();
    let release = () => {};
    let started = () => {};
    const going = new Promise<void>((resolve) => (started = resolve));
    const wait = defineTool({
      name: "wait",
      description: "Wait.",
      schema: z.object({}),
      run: () =>
        new Promise<string>((resolve) => {
          release = () => resolve("waited");
          started();
        }),
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("wait", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    const agent = defineAgent({
      name: "waiter",
      model,
      instructions: "Wait.",
      tools: [wait],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
    });
    try {
      const first = runtime
        .run(agent, "Wait.", {
          conversation: "chat-1",
          runId: "run-1",
          caller,
        })
        .then(resultOf);
      await going;
      await expect(
        runtime
          .run(agent, "Again.", {
            conversation: "chat-1",
            runId: "run-2",
            caller,
          })
          .then(resultOf),
      ).rejects.toThrow(
        'conversation "chat-1": run "run-1" goes on, so run "run-2" is refused',
      );
      release();
      await expect(first).resolves.toBe("Done.");
    } finally {
      await runtime.close();
    }
  });

  it("refuses a run that gives it another caller or context than its first run made it with", async () => {
    const { faux, models, model } = scripted();
    const where = defineTool({
      name: "where",
      description: "Say where.",
      schema: z.object({}),
      run: (_input, runtime: Runtime<{ root: string }>) => runtime.context.root,
    });
    faux.setResponses([fauxAssistantMessage([fauxText("Here.")])]);
    const agent = defineAgent({
      name: "where",
      model,
      instructions: "Say where.",
      tools: [where],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
    });
    try {
      const go = (runId: string, who: string, root: string) =>
        runtime
          .run(agent, "Where?", {
            conversation: "chat-1",
            runId,
            caller: { id: who },
            context: { root },
          })
          .then(resultOf);
      await go("run-1", "owner", "/work");
      await expect(go("run-2", "stranger", "/work")).rejects.toThrow(
        'conversation "chat-1" acts for "owner", not "stranger"',
      );
      await expect(go("run-2", "owner", "/other")).rejects.toThrow(
        'conversation "chat-1" was made with another context',
      );
    } finally {
      await runtime.close();
    }
  });

  it("runs each run on its own model, and a run started again keeps its own", async () => {
    const faux = fauxProvider({ models: [{ id: "main" }, { id: "fallback" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxText("Paris.")]),
      fauxAssistantMessage([fauxText("Rome.")]),
    ]);
    const geo = defineAgent({
      name: "geo",
      model: `${faux.provider.id}:main`,
      instructions: "Answer.",
      tools: [],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo],
    });
    let messages: Message[] = [];
    try {
      const go = (runId: string, model?: string) =>
        runtime
          .run(geo, "Capital?", {
            conversation: "chat-1",
            runId,
            caller,
            ...(model ? { model } : {}),
            onMessages: (all) => (messages = all),
          })
          .then(resultOf);
      await go("run-1");
      await go("run-2", `${faux.provider.id}:fallback`);
      await expect(go("run-2")).resolves.toBe("Rome.");
    } finally {
      await runtime.close();
    }
    expect(
      messages.flatMap((m) => (m.role === "assistant" ? [m.model] : [])),
    ).toEqual(["main", "fallback"]);
  });

  it("reports each run's own usage, and the runs' usage sums to what the conversation spent", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Paris, the capital and largest city of France."),
      ]),
      fauxAssistantMessage([fauxText("Rome.")]),
    ]);
    const geo = defineAgent({
      name: "geo",
      model,
      instructions: "Answer briefly.",
      tools: [],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo],
    });
    const spent: number[] = [];
    let messages: Message[] = [];
    try {
      for (const [runId, input] of [
        ["run-1", "Capital of France?"],
        ["run-2", "And of Italy?"],
      ] as const) {
        await runtime
          .run(geo, input, {
            conversation: "chat-1",
            runId,
            caller,
            onUsage: (usage) =>
              spent.push(
                Object.values(usage.models).reduce((n, u) => n + u.output, 0),
              ),
            onMessages: (all) => (messages = all),
          })
          .then(resultOf);
      }
    } finally {
      await runtime.close();
    }
    const answered = messages.flatMap((m) =>
      m.role === "assistant" ? [m.usage.output] : [],
    );
    expect(spent).toEqual(answered);
    expect(spent[1]).toBeLessThan(spent[0] ?? 0);
    expect(spent[1]).toBeGreaterThan(0);
  });
});

describe("a run's end", () => {
  it("calls onStarted once it is admitted, before its result, and again for the run started again", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([fauxAssistantMessage([fauxText("Paris.")])]);
    const geo = defineAgent({
      name: "geo",
      model,
      instructions: "Answer.",
      tools: [],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo],
    });
    const seen: string[] = [];
    try {
      for (let i = 0; i < 2; i++) {
        seen.push(
          await runtime
            .run(geo, "Capital?", {
              conversation: "c",
              runId: "1",
              caller,
              onStarted: () => seen.push("started"),
            })
            .then(resultOf),
        );
      }
    } finally {
      await runtime.close();
    }
    expect(seen).toEqual(["started", "Paris.", "started", "Paris."]);
  });

  it("refuses with RunRefused and its reason, never calling onStarted", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([fauxAssistantMessage([fauxText("Paris.")])]);
    const geo = defineAgent({
      name: "geo",
      model,
      instructions: "Answer.",
      tools: [],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [geo],
    });
    let started = 0;
    try {
      await runtime
        .run(geo, "Capital?", {
          conversation: "c",
          runId: "1",
          caller,
        })
        .then(resultOf);
      const refused = await runtime
        .run(geo, "Again?", {
          conversation: "c",
          runId: "2",
          caller: { id: "stranger" },
          onStarted: () => (started += 1),
        })
        .then(resultOf)
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(RunRefused);
      expect((refused as RunRefused).reason).toBe("other_caller");
    } finally {
      await runtime.close();
    }
    expect(started).toBe(0);
  });

  it("fails with RunFailed and its reason, after it started", async () => {
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage([fauxText("Done.")]),
      fauxAssistantMessage([fauxText("Done.")]),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    const judge = defineAgent({
      name: "judge",
      model,
      instructions: "Judge.",
      tools: [],
      output: verdict,
    });
    const failed = await once(judge, "Judge this.", { caller, models }).catch(
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(RunFailed);
    expect((failed as RunFailed).reason).toBe("no_submit");
  });
});

describe("a run's connections", () => {
  /** A fake notes service: a login is a token, and the connection reads the notes of whoever it is logged in as. */
  const notes = defineConnection({
    name: "notes",
    description: "The team's notes.",
    owner: "user",
    credential: z.object({ token: z.string().startsWith("tok-") }),
    connect: ({ token }) => ({ who: token.slice("tok-".length) }),
  });
  const stats = defineConnection({
    name: "stats",
    owner: "shared",
    credential: z.object({ token: z.string() }),
    connect: ({ token }) => ({ who: token }),
  });
  const read = (connection: typeof notes, name: string) =>
    defineTool({
      name,
      description: `Read through ${connection.name}.`,
      schema: z.object({}),
      uses: [connection],
      run: async (_input, runtime) =>
        `${connection.name} of ${(await runtime.use(connection)).who}`,
    });
  const readNotes = read(notes, "read_notes");
  const readStats = read(stats, "read_stats");

  /** A runtime whose agent reads through `tools`, with the deployment's logins, and what its tools gave the model. */
  async function setup(
    credentialFor: CredentialFor | undefined,
    tools = [readNotes],
  ) {
    const { faux, models, model } = scripted();
    const agent = defineAgent({
      name: "reader",
      model,
      instructions: "Read.",
      tools,
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
      ...(credentialFor ? { credentialFor } : {}),
    });
    const reads = () =>
      faux.setResponses([
        fauxAssistantMessage(
          tools.map((tool) => fauxToolCall(tool.name, {})),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Read.")]),
      ]);
    return { faux, agent, runtime, reads };
  }
  const results = (messages: Message[]) =>
    messages.flatMap((m) =>
      m.role === "toolResult" ? [JSON.stringify(m.content)] : [],
    );

  it("gives a tool the connection made from its caller's own login, and never the login", async () => {
    const logins: Record<string, string> = {
      owner: "tok-owner",
      stranger: "tok-stranger",
    };
    const { agent, runtime, reads } = await setup(({ caller }) => {
      const token = logins[caller.id];
      return token ? { token } : undefined;
    });
    const seen: string[] = [];
    let messages: Message[] = [];
    try {
      for (const who of ["owner", "stranger"]) {
        reads();
        await runtime
          .run(agent, "Read.", {
            conversation: who,
            runId: "1",
            caller: { id: who },
            onMessages: (all) => (messages = all),
          })
          .then(resultOf);
        seen.push(...results(messages));
      }
    } finally {
      await runtime.close();
    }
    expect(seen).toEqual([
      expect.stringContaining("notes of owner"),
      expect.stringContaining("notes of stranger"),
    ]);
    expect(JSON.stringify(messages)).not.toContain("tok-");
  });

  it("gives a shared login to each caller the deployment allows", async () => {
    const allowed = new Set(["owner", "stranger"]);
    const { agent, runtime, reads } = await setup(
      ({ caller }) =>
        allowed.has(caller.id) ? { token: "analytics" } : undefined,
      [readStats],
    );
    const seen: string[] = [];
    try {
      for (const who of ["owner", "stranger"]) {
        reads();
        await runtime
          .run(agent, "Read.", {
            conversation: who,
            runId: "1",
            caller: { id: who },
            onMessages: (all) => seen.push(...results(all)),
          })
          .then(resultOf);
      }
      const refused = await runtime
        .run(agent, "Read.", {
          conversation: "kim",
          runId: "1",
          caller: { id: "kim" },
        })
        .then(resultOf)
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ConnectionsMissing);
    } finally {
      await runtime.close();
    }
    expect(seen).toEqual([
      expect.stringContaining("stats of analytics"),
      expect.stringContaining("stats of analytics"),
    ]);
  });

  it("refuses a run whose caller has no login, before anything runs or is kept; once connected, the same run runs", async () => {
    let token: string | undefined;
    const { faux, agent, runtime, reads } = await setup(() =>
      token ? { token } : undefined,
    );
    const go = () =>
      runtime
        .run(agent, "Read.", { conversation: "c", runId: "1", caller })
        .then(resultOf);
    try {
      const refused = await go().catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ConnectionsMissing);
      expect((refused as ConnectionsMissing).reason).toBe("needs_connection");
      expect(
        (refused as ConnectionsMissing).connections.map((c) => c.name),
      ).toEqual(["notes"]);
      expect(faux.state.callCount).toBe(0);
      token = "tok-owner";
      reads();
      await expect(go()).resolves.toBe("Read.");
    } finally {
      await runtime.close();
    }
  });

  it("refuses a login that does not fit its credential, naming where and not what", async () => {
    const { agent, runtime } = await setup(() => ({ token: "secret-123" }));
    try {
      const failed = await runtime
        .run(agent, "Read.", { conversation: "c", runId: "1", caller })
        .then(resultOf)
        .catch((error: unknown) => error as Error);
      expect((failed as Error).message).toMatch(
        /notes.*does not fit its credential at token/,
      );
      expect((failed as Error).message).not.toContain("secret-123");
    } finally {
      await runtime.close();
    }
  });

  it("tells the model who each connection is logged in as, asked once when the run starts", async () => {
    let asked = 0;
    const crm = defineConnection({
      name: "crm",
      owner: "user",
      credential: z.object({ token: z.string() }),
      connect: ({ token }) => ({ token }),
      whoami: ({ token }) => {
        asked += 1;
        return {
          id: 7,
          name: `${token}'s account`,
          email: `${token}@lotus.test`,
        };
      },
    });
    const mine = defineTool({
      name: "my_leads",
      description: "Read my leads.",
      schema: z.object({}),
      uses: [crm],
      run: () => "no leads",
    });
    const { faux, models, model } = scripted();
    const prompts: string[] = [];
    faux.setResponses([
      (context: { messages: Message[] }) => {
        prompts.push(
          context.messages
            .flatMap((m) =>
              m.role === "system"
                ? Object.values(
                    (m as { sections?: Record<string, string> }).sections ?? {},
                  )
                : [],
            )
            .join("\n"),
        );
        return fauxAssistantMessage([fauxText("None of yours.")]);
      },
    ]);
    const agent = defineAgent({
      name: "seller",
      model,
      instructions: "Sell.",
      tools: [mine],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
      credentialFor: ({ caller }) => ({ token: caller.id }),
    });
    try {
      const go = () =>
        runtime
          .run(agent, "My leads?", {
            conversation: "c",
            runId: "1",
            caller,
          })
          .then(resultOf);
      await go();
      await go();
    } finally {
      await runtime.close();
    }
    expect(asked).toBe(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(
      "You act for owner.\nIn these services you are logged in as:\n" +
        "- crm: owner's account (id 7, owner@lotus.test): the login of the person you act for",
    );
    expect(prompts[0]!.indexOf("crm: owner's account")).toBeLessThan(
      prompts[0]!.indexOf("Sell."),
    );
  });

  it("says a shared login is not the person the agent acts for, and names that person", async () => {
    const odoo = defineConnection({
      name: "odoo",
      owner: "shared",
      credential: z.object({ token: z.string() }),
      connect: () => ({}),
      whoami: () => ({ id: 2, name: "Landl Agent" }),
    });
    const orders = defineTool({
      name: "my_orders",
      description: "Read my orders.",
      schema: z.object({}),
      uses: [odoo],
      run: () => "none",
    });
    const { faux, models, model } = scripted();
    let prompt = "";
    faux.setResponses([
      (context: { messages: Message[] }) => {
        prompt = JSON.stringify(context.messages);
        return fauxAssistantMessage([fauxText("None.")]);
      },
    ]);
    const agent = defineAgent({
      name: "orders",
      model,
      instructions: "Help.",
      tools: [orders],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
      credentialFor: () => ({ token: "shared" }),
    });
    try {
      await runtime
        .run(agent, "My orders?", {
          conversation: "c",
          runId: "1",
          caller: { id: "rep@lotus.test", name: "Ana Rep" },
        })
        .then(resultOf);
    } finally {
      await runtime.close();
    }
    expect(prompt).toContain("You act for Ana Rep (rep@lotus.test).");
    expect(prompt).toContain(
      "- odoo: Landl Agent (id 2): a shared login, not the person you act for",
    );
  });

  it("does not start a run whose connection cannot say who it is logged in as", async () => {
    const down = defineConnection({
      name: "odoo",
      owner: "user",
      credential: z.object({ token: z.string() }),
      connect: () => ({}),
      whoami: () => {
        throw new Error("odoo is down");
      },
    });
    const read = defineTool({
      name: "read_odoo",
      description: "Read Odoo.",
      schema: z.object({}),
      uses: [down],
      run: () => "x",
    });
    const { faux, models, model } = scripted();
    const agent = defineAgent({
      name: "reader",
      model,
      instructions: "Read.",
      tools: [read],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
      credentialFor: () => ({ token: "t" }),
    });
    try {
      const refused = await runtime
        .run(agent, "Read.", { conversation: "c", runId: "1", caller })
        .then(resultOf)
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(RunRefused);
      expect(refused).toMatchObject({
        reason: "connection_failed",
        message: expect.stringContaining("odoo is down"),
      });
      expect(faux.state.callCount).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("refuses at open an agent whose tools use a connection when the runtime has no credentialFor", async () => {
    await expect(setup(undefined)).rejects.toThrow(
      'tool "read_notes" uses connection "notes", and the runtime has no credentialFor',
    );
  });

  it("refuses a connection given with provide: its logins come from credentialFor", async () => {
    const { models } = scripted();
    await expect(
      openRuntime({
        storage: new MemoryStorage(),
        models,
        agents: [],
        resources: [provide(notes, () => ({ who: "x" }))],
      }),
    ).rejects.toThrow('resource "notes" is a connection');
  });

  it("starts a run someone attends without a login: the call asks, and once connected goes on, and the model knows who it acts as", async () => {
    let login: string | undefined;
    const crm = defineConnection({
      name: "crm",
      description: "The CRM.",
      owner: "user",
      credential: z.object({ token: z.string() }),
      connect: ({ token }) => ({ token }),
      whoami: ({ token }) => ({ id: 7, name: `${token}'s account` }),
    });
    const mine = defineTool({
      name: "my_leads",
      description: "Read my leads.",
      schema: z.object({}),
      uses: [crm],
      run: async (_input, runtime) =>
        `leads of ${(await runtime.use(crm)).token}`,
    });
    const { faux, models, model } = scripted();
    const prompts: string[] = [];
    const prompted =
      (reply: ReturnType<typeof fauxAssistantMessage>) =>
      (context: { messages: Message[] }) => {
        prompts.push(
          context.messages
            .flatMap((m) =>
              m.role === "system"
                ? Object.values(
                    (m as { sections?: Record<string, string> }).sections ?? {},
                  )
                : [],
            )
            .join("\n"),
        );
        return reply;
      };
    faux.setResponses([
      prompted(
        fauxAssistantMessage([fauxToolCall("my_leads", {}, { id: "l" })], {
          stopReason: "toolUse",
        }),
      ),
      prompted(fauxAssistantMessage([fauxText("Two leads.")])),
    ]);
    const agent = defineAgent({
      name: "seller",
      model,
      instructions: "Sell.",
      tools: [mine],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
      credentialFor: () => (login ? { token: login } : undefined),
    });
    const options = { conversation: "c", runId: "1", caller, attended: true };
    try {
      await expect(runtime.run(agent, "My leads?", options)).resolves.toEqual({
        status: "interrupted",
        interrupts: [
          {
            id: "l:connection-crm:0",
            callId: "l",
            value: {
              type: "connection",
              name: "crm",
              description: "The CRM.",
              owner: "user",
            },
          },
        ],
      });
      // Approved while still not connected: it asks again.
      await expect(
        runtime.run(
          agent,
          { resume: { "l:connection-crm:0": { type: "approve" } } },
          options,
        ),
      ).resolves.toMatchObject({
        status: "interrupted",
        interrupts: [{ id: "l:connection-crm:1" }],
      });
      login = "owner";
      await expect(
        runtime
          .run(
            agent,
            { resume: { "l:connection-crm:1": { type: "approve" } } },
            options,
          )
          .then(resultOf),
      ).resolves.toBe("Two leads.");
    } finally {
      await runtime.close();
    }
    expect(prompts[0]).not.toContain("logged in as");
    expect(prompts[1]).toContain("- crm: owner's account (id 7)");
  });

  it("ends the call with an error the model reads when the person rejects connecting, and the tool never runs", async () => {
    const crm = defineConnection({
      name: "crm",
      owner: "user",
      credential: z.object({ token: z.string() }),
      connect: ({ token }) => ({ token }),
    });
    let ran = false;
    const mine = defineTool({
      name: "my_leads",
      description: "Read my leads.",
      schema: z.object({}),
      uses: [crm],
      run: async (_input, runtime) => {
        ran = true;
        return (await runtime.use(crm)).token;
      },
    });
    const { faux, models, model } = scripted();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("my_leads", {}, { id: "l" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Not connected.")]),
    ]);
    const agent = defineAgent({
      name: "seller",
      model,
      instructions: "Sell.",
      tools: [mine],
    });
    const runtime = await openRuntime({
      storage: new MemoryStorage(),
      models,
      agents: [agent],
      credentialFor: () => undefined,
    });
    const options = { conversation: "c", runId: "1", caller, attended: true };
    let messages: Message[] = [];
    try {
      await runtime.run(agent, "My leads?", options);
      await runtime
        .run(
          agent,
          {
            resume: {
              "l:connection-crm:0": { type: "reject", message: "later" },
            },
          },
          { ...options, onMessages: (all) => (messages = all) },
        )
        .then(resultOf);
    } finally {
      await runtime.close();
    }
    expect(ran).toBe(false);
    const result = messages.find((m) => m.role === "toolResult");
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain(
      "No access to crm: the person you act for did not connect it, and says: later.",
    );
  });

  it("gives the model no access, and asks nobody, for a shared login the caller may not use", async () => {
    const { agent, runtime, reads } = await setup(() => undefined, [readStats]);
    let messages: Message[] = [];
    try {
      reads();
      await runtime
        .run(agent, "Read.", {
          conversation: "c",
          runId: "1",
          caller,
          attended: true,
          onMessages: (all) => (messages = all),
        })
        .then(resultOf);
    } finally {
      await runtime.close();
    }
    expect(results(messages)).toEqual([
      expect.stringContaining("No access to stats"),
    ]);
  });

  it("drops a login the service refuses, so the next call asks the deployment again", async () => {
    let given = 0;
    let refuse = true;
    const flaky = defineTool({
      name: "read_notes",
      description: "Read notes.",
      schema: z.object({}),
      uses: [notes],
      run: async (_input, runtime) => {
        const { who } = await runtime.use(notes);
        if (refuse) {
          refuse = false;
          throw new LoginRejected("notes");
        }
        return `notes of ${who}`;
      },
    });
    const { faux, agent, runtime } = await setup(() => {
      given += 1;
      return { token: `tok-${given}` };
    }, [flaky]);
    let messages: Message[] = [];
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("read_notes", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("read_notes", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Read.")]),
    ]);
    try {
      await runtime
        .run(agent, "Read.", {
          conversation: "c",
          runId: "1",
          caller,
          attended: true,
          onMessages: (all) => (messages = all),
        })
        .then(resultOf);
    } finally {
      await runtime.close();
    }
    expect(results(messages)).toEqual([
      expect.stringContaining("the service refused the login"),
      expect.stringContaining("notes of 2"),
    ]);
  });

  it("fails a run nobody attends whose login is gone by the call, with needs_connection, before the tool acts", async () => {
    let checks = 0;
    const { agent, runtime, reads } = await setup(() =>
      ++checks === 1 ? { token: "tok-owner" } : undefined,
    );
    try {
      reads();
      const failed = await runtime
        .run(agent, "Read.", { conversation: "c", runId: "1", caller })
        .catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(RunFailed);
      expect(failed).toMatchObject({
        reason: "needs_connection",
        message: expect.stringContaining("connect notes"),
      });
    } finally {
      await runtime.close();
    }
  });
});

describe("code mode", () => {
  it("gives every agent the codemode tool, whose script calls the agent's tools", async () => {
    const { faux, models, model } = scripted();
    const calls: string[] = [];
    const stock = defineTool({
      name: "read_stock",
      description: "Read the stock of a SKU.",
      schema: z.object({ sku: z.string() }),
      run: ({ sku }) => {
        calls.push(sku);
        return { sku, units: 12 };
      },
    });
    let messages: Message[] = [];
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: 'const a = await tools.read_stock({ sku: "A1" });\nconst b = await tools.read_stock({ sku: "B2" });\ntext(a.units + b.units);',
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("24 units.")]),
    ]);
    const agent = defineAgent({
      name: "stock",
      model,
      instructions: "Read stock.",
      tools: [stock],
    });

    await expect(
      once(agent, "How many A1 and B2?", {
        caller,
        models,
        onMessages: (all: Message[]) => (messages = all),
      }),
    ).resolves.toBe("24 units.");
    expect(calls).toEqual(["A1", "B2"]);
    // Only the script's output reaches the model, with the values its calls gave.
    const result = messages.find((m) => m.role === "toolResult");
    expect(result).toMatchObject({ toolName: "codemode", isError: false });
    expect(JSON.stringify(result?.content)).toContain("24");
  });
});
