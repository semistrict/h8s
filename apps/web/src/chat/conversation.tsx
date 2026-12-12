import { AssistantRuntimeProvider, ComposerPrimitive as Composer, MessagePrimitive as Message,
  ThreadPrimitive as Thread, useExternalStoreRuntime, useAuiState, ActionBarPrimitive } from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import { Button } from "@base-ui/react/button";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Check, Copy, Layers3, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ChatFrame, ChatMessage } from "../agent/thread-stream";
import { ToolCalls } from "./tool-calls";
import { post, readThread } from "./api";

function UserMessage() {
  return <Message.Root className="ml-auto w-fit max-w-[88%] rounded-3xl bg-white/[.085] px-5 py-3 whitespace-pre-wrap">
    <Message.Parts />
  </Message.Root>;
}

function Markdown() {
  return <MarkdownTextPrimitive className="prose" components={{ img: () => null }} />;
}

function Reply() {
  const calls = useAuiState(state => state.message.metadata.custom.calls) as ChatMessage["calls"];
  if (calls) return <Message.Root><ToolCalls calls={calls} /></Message.Root>;
  return <Message.Root className="group">
    <Message.Parts components={{ Text: Markdown }} />
    <ActionBarPrimitive.Copy aria-label="Copy response" className="icon mt-2 -ml-2 text-neutral-500">
      <Message.If copied><Check /></Message.If><Message.If copied={false}><Copy /></Message.If>
    </ActionBarPrimitive.Copy>
  </Message.Root>;
}

const convertMessage = (message: ChatMessage) => message.calls
  ? { ...message, metadata: { custom: { calls: message.calls } } }
  : message;

export function Conversation({ id, cursor, appName, readOnly, shareWith, orgName, onCreated }: {
  id?: string; cursor?: string; appName?: string; readOnly: boolean; shareWith?: string; orgName?: string; onCreated: (id: string) => void;
}) {
  const client = useQueryClient();
  const [frame, setFrame] = useState<ChatFrame>(() =>
    (readOnly ? undefined : client.getQueryData<ChatFrame>(["conversation", id])) ?? { messages: [], running: false });
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(!!id);
  const [sending, setSending] = useState(false);
  const [retry, setRetry] = useState("");
  const mounted = useRef(false);
  const delivered = useRef(cursor);

  useEffect(() => {
    if (cursor === undefined || frame.running || loading) return;
    if (delivered.current !== undefined && delivered.current !== cursor) setRevision((n) => n + 1);
    delivered.current = cursor;
  }, [cursor, frame.running, loading]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    readThread(id, controller.signal, (update) => {
      if (controller.signal.aborted) return;
      setLoading(false);
      setFrame(update);
      if (!update.running && !readOnly) {
        client.setQueryData(["conversation", id], update);
        void client.invalidateQueries({ queryKey: ["apps"] });
      }
    }).catch((error) => {
      if (controller.signal.aborted) return;
      setLoading(false);
      setFrame((prev) => ({ ...prev, running: false, error: error.message }));
    });
    return () => controller.abort();
  }, [client, id, revision, readOnly]);

  async function send(prompt: string) {
    if (readOnly || !prompt.trim() || sending || frame.running || loading) return;
    setSending(true);
    setRetry("");
    setFrame({ running: true, messages: [...frame.messages, { id: "pending", role: "user", content: prompt }] });
    try {
      const result = await post({ type: "send", prompt, id, shareWith });
      void client.invalidateQueries({ queryKey: ["apps"] });
      if (!mounted.current) return;
      if (!id) {
        client.setQueryData(["conversation", result.id], {
          running: true, messages: [{ id: "pending", role: "user", content: prompt }],
        });
        onCreated(result.id);
      } else {
        setRevision((n) => n + 1);
      }
    } catch (error) {
      setRetry(prompt);
      setFrame({ ...frame, error: (error as Error).message });
    } finally {
      setSending(false);
    }
  }
  const runtime = useExternalStoreRuntime({
    messages: frame.messages, convertMessage, isRunning: frame.running,
    isDisabled: readOnly || loading,
    onNew: async ({ content }) => send(content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")),
    onCancel: async () => {
      if (readOnly || !id || sending) return;
      try {
        await post({ type: "stop", id });
        setRevision((n) => n + 1);
      } catch (error) {
        setFrame((prev) => ({ ...prev, error: (error as Error).message }));
      }
    },
  });
  const empty = !id && !frame.messages.length;
  return <AssistantRuntimeProvider runtime={runtime}>
    <Thread.Root className="relative flex min-h-0 flex-1 flex-col">
      {!empty && <Thread.Viewport className="min-h-0 flex-1 overflow-y-auto px-4">
        <div className="mx-auto max-w-3xl space-y-7 py-7 leading-7 [overflow-wrap:anywhere]">
          {loading && !frame.messages.length && <p className="animate-pulse text-sm text-neutral-400">Loading conversation…</p>}
          <Thread.Messages components={{ UserMessage, AssistantMessage: Reply }} />
          {frame.running && frame.activity ? <span className="animate-pulse text-sm text-neutral-400" role="status">{frame.activity}…</span> :
            frame.running && frame.messages.at(-1)?.role !== "assistant" &&
            <span className="inline-block size-3 animate-pulse rounded-full bg-orange-300" role="status" aria-label="Thinking" />}
        </div>
      </Thread.Viewport>}
      <div className={`relative mx-auto w-full max-w-3xl px-4 pb-5 sm:px-5 ${empty ? "my-auto sm:-translate-y-10" : ""}`}>
        {empty ? <div className="mb-7 text-center">
          <Layers3 className="mx-auto mb-5 size-10 text-orange-400" />
          <h1 className="text-3xl font-medium tracking-tight sm:text-4xl">What are we setting up?</h1>
          <p className="mt-3 text-sm text-neutral-400 sm:text-base">Start with an app name, a website, or a Git repository.</p>
          {shareWith && <p className="mt-2 text-sm text-neutral-400">Everyone in {orgName} can read this chat.</p>}
        </div> : <Thread.ScrollToBottom aria-label="Jump to latest" className="icon absolute -top-11 left-1/2 -translate-x-1/2 rounded-full border border-white/10 bg-neutral-800 disabled:hidden"><ArrowDown /></Thread.ScrollToBottom>}
        {frame.error && <div role="alert" className="mb-3 flex items-center gap-2 text-sm text-orange-200">{frame.error}
          <Button className="underline" onClick={() => retry ? send(retry) : setRevision((n) => n + 1)}>{retry ? "Retry" : "Reload"}</Button>
        </div>}
        {!readOnly && <Composer.Root className="flex items-end gap-2 rounded-[28px] border border-white/10 bg-[#2b2c2e] p-2 shadow-xl shadow-black/10 transition-colors focus-within:border-white/25">
          <Composer.Input aria-label="Message h8s" maxLength={16000} rows={1} maxRows={9} autoFocus placeholder={id ? `Message ${appName ?? "h8s"}…` : "Describe your app…"}
            className="min-w-0 flex-1 resize-none px-3 py-2.5 leading-6 outline-none placeholder:text-neutral-400" />
          {frame.running ? <Composer.Cancel disabled={sending} aria-label="Stop response" className="send"><Square className="size-4 fill-current" /></Composer.Cancel> :
            <Composer.Send aria-label="Send message" className="send"><ArrowUp className="size-5" strokeWidth={2.5} /></Composer.Send>}
        </Composer.Root>}
      </div>
    </Thread.Root>
  </AssistantRuntimeProvider>;
}
