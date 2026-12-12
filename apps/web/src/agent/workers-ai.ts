import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";

export const modelId = "@cf/zai-org/glm-4.7-flash";

// Pi handles tool calls, streaming and transcript conversion. The Worker binding
// handles authentication and transport, so no Cloudflare account token is stored.
export function workersAIProvider(ai: Ai): ReturnType<typeof cloudflareWorkersAIProvider> {
  const provider = cloudflareWorkersAIProvider();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = await request.json<Record<string, unknown>>();
    const { model, reasoning_effort, ...params } = body;
    if (model !== modelId || !Array.isArray(params.messages)) throw new Error("Invalid Workers AI request");
    const response = await ai.run(modelId, {
      ...params,
      messages: params.messages,
      stream: true,
      chat_template_kwargs: { enable_thinking: false },
    }, { returnRawResponse: true, signal: request.signal });
    if (!response.ok) console.error("Workers AI request failed", response.status);
    return response;
  };
  const options = { apiKey: "binding", fetch };
  return {
    ...provider,
    auth: { apiKey: { name: "Workers AI binding", resolve: async () => ({ auth: {} }) } },
    stream: (model, context, opts) => provider.stream(model, context, Object.assign({}, opts, options)),
    streamSimple: (model, context, opts) => provider.streamSimple(model, context, { ...opts, ...options }),
  };
}
