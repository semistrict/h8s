import { AssistantRuntimeProvider, ComposerPrimitive as Composer, MessagePrimitive as Message,
  ThreadPrimitive as Thread, useExternalStoreRuntime, ActionBarPrimitive } from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import { Button } from "@base-ui/react/button";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, BookOpen, Check, Cloud, Copy, GitBranch, Layers3, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ChatFrame, ChatMessage } from "../agent/thread-stream";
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
  return <Message.Root className="group">
    <Message.Parts components={{ Text: Markdown }} />
    <ActionBarPrimitive.Copy aria-label="Copy response" className="icon mt-2 -ml-2 text-neutral-500">
      <Message.If copied><Check /></Message.If><Message.If copied={false}><Copy /></Message.If>
    </ActionBarPrimitive.Copy>
  </Message.Root>;
}

const prompts = [
  { icon: Cloud, label: "Check regions", prompt: "What's the status of my regions?" },
  { icon: BookOpen, label: "List skills", prompt: "List available operator skills" },
  { icon: GitBranch, label: "Explain canaries", prompt: "Walk me through a canary rollout" },
];

const convertMessage = (message: ChatMessage) => message;

export function Conversation({ id, onCreated }: { id?: string; onCreated: (id: string) => void }) {
  const client = useQueryClient();
  const [frame, setFrame] = useState<ChatFrame>(() =>
    client.getQueryData<ChatFrame>(["conversation", id]) ?? { messages: [], running: false });
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(!!id);
  const [sending, setSending] = useState(false);
  const [retry, setRetry] = useState("");
  const mounted = useRef(false);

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
      if (!update.running) client.setQueryData(["conversation", id], update);
    }).catch((error) => {
      if (controller.signal.aborted) return;
      setLoading(false);
      setFrame((prev) => ({ ...prev, running: false, error: error.message }));
    });
    return () => controller.abort();
  }, [client, id, revision]);

  async function send(prompt: string) {
    if (!prompt.trim() || sending || frame.running || loading) return;
    setSending(true);
    setRetry("");
    setFrame({ running: true, messages: [...frame.messages, { id: "pending", role: "user", content: prompt }] });
    try {
      const result = await post({ type: "send", prompt, id });
      void client.invalidateQueries({ queryKey: ["threads"] });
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
    isDisabled: loading,
    onNew: async ({ content }) => send(content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")),
    onCancel: async () => {
      if (!id || sending) return;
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
          {frame.running && frame.messages.at(-1)?.role !== "assistant" &&
            <span className="inline-block size-3 animate-pulse rounded-full bg-orange-300" role="status" aria-label="Thinking" />}
        </div>
      </Thread.Viewport>}
      <div className={`relative mx-auto w-full max-w-3xl px-4 pb-5 sm:px-5 ${empty ? "my-auto sm:-translate-y-10" : ""}`}>
        {empty ? <div className="mb-7 text-center">
          <Layers3 className="mx-auto mb-5 size-10 text-orange-400" />
          <h1 className="text-3xl font-medium tracking-tight sm:text-4xl">What should we check?</h1>
        </div> : <Thread.ScrollToBottom aria-label="Jump to latest" className="icon absolute -top-11 left-1/2 -translate-x-1/2 rounded-full border border-white/10 bg-neutral-800 disabled:hidden"><ArrowDown /></Thread.ScrollToBottom>}
        {frame.error && <div role="alert" className="mb-3 flex items-center gap-2 text-sm text-orange-200">{frame.error}
          <Button className="underline" onClick={() => retry ? send(retry) : setRevision((n) => n + 1)}>{retry ? "Retry" : "Reload"}</Button>
        </div>}
        <Composer.Root className="flex items-end gap-2 rounded-[28px] border border-white/10 bg-[#2b2c2e] p-2 shadow-xl shadow-black/10 transition-colors focus-within:border-white/25">
          <Composer.Input aria-label="Message h8s" maxLength={16000} rows={1} maxRows={9} placeholder="Ask h8s about your infrastructure…"
            className="min-w-0 flex-1 resize-none px-3 py-2.5 leading-6 outline-none placeholder:text-neutral-400" />
          {frame.running ? <Composer.Cancel disabled={sending} aria-label="Stop response" className="send"><Square className="size-4 fill-current" /></Composer.Cancel> :
            <Composer.Send aria-label="Send message" className="send"><ArrowUp className="size-5" strokeWidth={2.5} /></Composer.Send>}
        </Composer.Root>
        {empty && <div className="mt-5 flex flex-wrap justify-center gap-2">
          {prompts.map(({ icon: Icon, label, prompt }) => <Button key={label} onClick={() => send(prompt)}
            className="flex items-center gap-2 rounded-full border border-white/10 px-3.5 py-2 text-sm text-neutral-300 transition hover:bg-white/5">
            <Icon className="size-4 text-orange-300" />{label}
          </Button>)}
        </div>}
      </div>
    </Thread.Root>
  </AssistantRuntimeProvider>;
}
