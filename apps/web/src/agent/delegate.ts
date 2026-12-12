import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { eq } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { z } from "zod";
import * as schema from "../db/global/schema";
import type { AgentRuntime } from "./pi-harness";
import { messageInstructions } from "./events";

export function delegateTool(db: DrizzleSqliteDODatabase<typeof schema>, runtime: () => Promise<AgentRuntime>,
  tools: ToolRegistration[]) {
  const { threads } = schema;
  return defineTool({
    name: "start_subagent", replay: "unsafe",
    description: "Give a focused task to a named specialist for this app. The same name resumes the same subthread. Returns the specialist's answer.",
    parameters: { type: "object", properties: {
      name: { type: "string" }, task: { type: "string" },
    }, required: ["name", "task"] },
    execute: async (args, api) => {
      const { name, task } = z.object({
        name: z.string().trim().min(1).max(64), task: z.string().trim().min(1).max(4000),
      }).parse(args);
      const parent = db.select().from(threads).where(eq(threads.conversation, api.conversationId)).get();
      if (!parent?.app || parent.app.archived || parent.parentId) throw new Error("No active parent app");
      const { harness, modelRef } = await runtime();
      const agent = { model: modelRef, tools, maxTurns: 6, instructions: [
        "You are a specialist helping one application. Inspect the requested issue with read tools, then answer briefly. You cannot deploy or change configuration.",
        messageInstructions,
      ].join("\n") };
      const find = () => db.select().from(threads).where(eq(threads.parentId, parent.id)).all()
        .find((row) => row.title.toLowerCase() === name.toLowerCase());
      let child = find();
      if (!child) {
        const created = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, context);
        child = find() ?? db.insert(threads).values({
          id: crypto.randomUUID(), title: name, parentId: parent.id, owner: parent.owner,
          conversation: created.id, updatedAt: Date.now(),
        }).returning().get();
      }
      const conversation = await harness.conversation(child.conversation as ConversationId, context);
      if (!conversation) throw new Error("Missing specialist conversation");
      await conversation.configure(agent, context);
      const input = await conversation.submit({ type: "input", content: task, whenBusy: "reject" }, context);
      const settled = await input.wait(context);
      if (settled.status !== "done") throw new Error("Specialist did not complete the task.");
      const answer = (await conversation.context(context)).messages.at(-1);
      if (answer?.role !== "assistant") throw new Error("Specialist did not return an answer.");
      const text = answer.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
      return { output: [{ type: "text", text: JSON.stringify({ agentId: child.id, name, answer: text }) }] };
    },
  });
}
