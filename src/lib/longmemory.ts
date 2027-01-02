/**
 * Optional LongMemory provider adapter.
 *
 * LongMemory is an optional dependency (`longmemory@^2.1.6`, npm, ESM only,
 * Node.js >= 20). Install it with `npm install longmemory` only when this
 * opt-in integration is enabled. The package is imported lazily so the default
 * runtime path never loads it or requires it to be installed.
 *
 * Official usage verified against the published package:
 *   createMemory({ store: "sqlite", db_path, tenant_id, user_id })
 *   memory.ingest({ user_id, text })
 *   memory.recall({ text, mode: "strict" })
 *   memory.close()
 */
export interface LongMemoryOptions {
  store?: "sqlite";
  db_path?: string;
  tenant_id?: string;
  user_id?: string;
}

export interface LongMemoryIngestInput {
  user_id: string;
  text: string;
}

export interface LongMemoryRecallInput {
  text: string;
  mode: "strict";
}

export interface LongMemoryProvider {
  ingest(input: LongMemoryIngestInput): Promise<unknown>;
  recall(input: LongMemoryRecallInput): Promise<unknown>;
  close(): Promise<void>;
}

export async function createLongMemoryProvider(
  options?: LongMemoryOptions,
): Promise<LongMemoryProvider> {
  const { createMemory } = await import("longmemory");
  const memory = options ? await createMemory(options) : await createMemory();
  let closed = false;

  return {
    async ingest(input) {
      return memory.ingest(input);
    },
    async recall(input) {
      return memory.recall(input);
    },
    async close() {
      if (closed) return;
      closed = true;
      await memory.close();
    },
  };
}
