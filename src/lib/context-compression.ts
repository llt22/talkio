/**
 * Context Compression — dynamically compresses old messages before sending to API.
 *
 * Strategy: estimate token count of messages array. If over threshold,
 * call a cheap model to summarize the oldest messages into a single
 * "[Previous conversation summary]" message, keeping recent messages intact.
 *
 * Inspired by LobeChat's compressContext / summaryHistory chains.
 */
import { generateText } from "ai";
import { encode } from "gpt-tokenizer";
import { getLanguageModel } from "../services/runtime/ai-sdk/ai-sdk-runtime";
import type { ApiFormat } from "../types";

// ── Token estimation ──

/** Rough token estimate: ~4 chars per token for English, ~2 for CJK */
export function estimateTokens(text: string): number {
  return text ? encode(text).length : 0;
}

/** Estimate total tokens for an array of API messages */
export function estimateMessagesTokens(
  messages: Array<{ role: string; content: unknown }>,
): number {
  let total = 0;
  for (const m of messages) {
    total += 4; // message overhead
    if (typeof m.content === "string") {
      total += estimateTokens(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === "text" && part.text) total += estimateTokens(part.text);
        if (part.type === "image") total += 85; // image token estimate
      }
    }
  }
  return total;
}

// ── Compression prompt ──

const COMPRESS_SYSTEM_PROMPT = `You are a conversation context compressor. Create a concise summary that preserves essential information for conversation continuity.

## Rules
- Output in the SAME LANGUAGE as the conversation
- Preserve ALL technical terms, code, file paths, and proper nouns exactly
- Achieve 70-80% compression (summary = 20-30% of original)
- Use bullet points for clarity
- Never invent information not present in the original

## Output Format
Structure using these sections (omit empty ones):

### Context
Brief background (1-2 sentences)

### Key Information
- Critical facts, data, specifications
- Technical details, configurations

### Decisions & Action Items
- Decisions made, solutions agreed upon
- Tasks planned, next steps

### Code & Technical
\`\`\`
Essential code snippets or commands
\`\`\``;

const COMPRESS_USER_PROMPT = `Please compress the above conversation history into a structured summary. Output ONLY the summary, no commentary.`;

// ── Compression logic ──

export interface ContextMemorySink {
  ingest(input: { user_id: string; text: string }): Promise<unknown>;
}

export interface CompressOptions {
  /** Max tokens before compression triggers (default: 8000) */
  maxTokens?: number;
  /** Number of recent messages to always keep uncompressed (default: 6) */
  keepRecentCount?: number;
  /** Provider base URL for compression model call */
  baseUrl: string;
  /** Headers for the API call */
  headers: Record<string, string>;
  /** Model ID to use for compression (should be cheap/fast) */
  model: string;
  /** API format: chat-completions or responses */
  apiFormat?: ApiFormat;
  /** AbortSignal */
  signal?: AbortSignal;
  /** Optional opt-in long-term memory sink for generated summaries. */
  memory?: {
    sink: ContextMemorySink;
    userId: string;
  };
}

async function storeSummaryInMemory(
  summary: string,
  memory: CompressOptions["memory"],
): Promise<void> {
  if (!memory) return;
  try {
    await memory.sink.ingest({ user_id: memory.userId, text: summary });
  } catch (err) {
    console.warn("[ContextCompression] Failed to store summary in memory:", err);
  }
}

/** Split messages into system, old (to compress), and recent (to keep) */
function splitMessages(
  messages: Array<{ role: string; content: unknown }>,
  keepRecentCount: number,
): {
  systemMsgs: Array<{ role: string; content: unknown }>;
  toCompress: Array<{ role: string; content: unknown }>;
  toKeep: Array<{ role: string; content: unknown }>;
} {
  const systemMsgs: Array<{ role: string; content: unknown }> = [];
  const convMsgs: Array<{ role: string; content: unknown }> = [];
  for (const m of messages) {
    if (m.role === "system") systemMsgs.push(m);
    else convMsgs.push(m);
  }
  const keepCount = Math.min(keepRecentCount, convMsgs.length);
  let cutIdx = convMsgs.length - keepCount;
  // A `tool` message must be preceded by an assistant `tool_calls`. If the
  // cut lands such that the kept slice starts with one or more tool messages,
  // their assistant calls are in the dropped portion — pull the cut forward
  // so we don't surface an orphan tool result. (Defensive: current callers
  // pass apiMessages from buildApiMessagesForParticipant, which never emits
  // tool-role messages, but keep this consistent with injectSummary.)
  while (cutIdx < convMsgs.length && convMsgs[cutIdx].role === "tool") {
    cutIdx++;
  }
  return {
    systemMsgs,
    toCompress: convMsgs.slice(0, cutIdx),
    toKeep: convMsgs.slice(cutIdx),
  };
}

/** Call the LLM to generate a compression summary */
async function callCompressionApi(
  toCompress: Array<{ role: string; content: unknown }>,
  baseUrl: string,
  headers: Record<string, string>,
  model: string,
  apiFormat?: ApiFormat,
  signal?: AbortSignal,
): Promise<string> {
  const compressText = toCompress
    .map((m) => {
      const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      return `[${m.role}]: ${content}`;
    })
    .join("\n\n");

  const llm = getLanguageModel({ apiFormat, baseUrl, headers, modelId: model });
  const { text } = await generateText({
    model: llm,
    system: COMPRESS_SYSTEM_PROMPT,
    messages: [
      { role: "user", content: compressText },
      { role: "user", content: COMPRESS_USER_PROMPT },
    ],
    maxOutputTokens: 1000,
    temperature: 0.2,
    abortSignal: signal,
  });
  return text;
}

/**
 * Compress API messages if they exceed the token threshold.
 * Returns the (possibly compressed) messages array.
 */
export async function compressIfNeeded(
  messages: Array<{ role: string; content: unknown }>,
  options: CompressOptions,
): Promise<{ messages: Array<{ role: string; content: unknown }>; compressed: boolean }> {
  const { maxTokens = 8000, keepRecentCount = 6, baseUrl, headers, model, signal } = options;

  if (estimateMessagesTokens(messages) <= maxTokens) {
    return { messages, compressed: false };
  }

  const { systemMsgs, toCompress, toKeep } = splitMessages(messages, keepRecentCount);
  if (toCompress.length <= 1) return { messages, compressed: false };

  try {
    const summary = await callCompressionApi(
      toCompress,
      baseUrl,
      headers,
      model,
      options.apiFormat,
      signal,
    );
    const originalTokens = estimateMessagesTokens(toCompress);
    const compressedTokens = estimateTokens(summary);
    console.log(
      `[ContextCompression] ${toCompress.length} messages: ${originalTokens} → ${compressedTokens} tokens (${Math.round((1 - compressedTokens / originalTokens) * 100)}% reduction)`,
    );
    await storeSummaryInMemory(summary, options.memory);
    return {
      messages: [
        ...systemMsgs,
        { role: "user", content: `[Previous conversation summary]\n${summary}` },
        ...toKeep,
      ],
      compressed: true,
    };
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    console.warn("[ContextCompression] Failed, using original messages:", err);
    return { messages, compressed: false };
  }
}

// ── Manual compression cache ──

/** In-memory cache: conversationId → summary text */
const _manualSummaryCache = new Map<string, string>();

export function getManualSummary(conversationId: string): string | null {
  return _manualSummaryCache.get(conversationId) ?? null;
}

export function setManualSummary(conversationId: string, summary: string): void {
  _manualSummaryCache.set(conversationId, summary);
}

export function clearManualSummary(conversationId: string): void {
  _manualSummaryCache.delete(conversationId);
}

/**
 * Manually compress the conversation history right now.
 * Returns the generated summary text.
 */
export async function manualCompress(
  messages: Array<{ role: string; content: unknown }>,
  options: Omit<CompressOptions, "maxTokens">,
): Promise<{ summary: string; originalTokens: number; compressedTokens: number }> {
  const { toCompress } = splitMessages(messages, options.keepRecentCount ?? 4);
  if (toCompress.length <= 1) throw new Error("Not enough messages to compress");

  const summary = await callCompressionApi(
    toCompress,
    options.baseUrl,
    options.headers,
    options.model,
    options.apiFormat,
    options.signal,
  );
  const originalTokens = estimateMessagesTokens(toCompress);
  const compressedTokens = estimateTokens(summary);
  await storeSummaryInMemory(summary, options.memory);
  return { summary, originalTokens, compressedTokens };
}
