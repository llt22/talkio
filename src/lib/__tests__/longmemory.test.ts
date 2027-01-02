import { describe, expect, it } from "vitest";
import { compressIfNeeded } from "../context-compression";
import { createLongMemoryProvider } from "../longmemory";

describe("LongMemory optional provider", () => {
  it("ingests and recalls against the in-memory store", async () => {
    const provider = await createLongMemoryProvider();
    try {
      await provider.ingest({ user_id: "alice", text: "I prefer TypeScript" });
      const result = await provider.recall({ text: "What language?", mode: "strict" });
      expect(result).toBeDefined();
    } finally {
      await provider.close();
    }
  });

  it("stays out of the default compression path", async () => {
    const ingested: string[] = [];
    const result = await compressIfNeeded([{ role: "user", content: "hello" }], {
      baseUrl: "http://localhost",
      headers: {},
      model: "test-model",
      maxTokens: 1000,
      memory: {
        userId: "alice",
        sink: {
          async ingest(input) {
            ingested.push(input.text);
          },
        },
      },
    });

    expect(result.compressed).toBe(false);
    expect(ingested).toEqual([]);
  });
});
