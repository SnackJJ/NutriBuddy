import { describe, expect, it } from "vitest";
import { createInMemoryAgentMemoryStore, createMemoryTable } from "@/agent/memory/inMemoryStore";
import { cosineSimilarity, parseVector, selectRecalled } from "@/agent/memory/rank";
import { createSupabaseAgentMemoryStore } from "@/agent/memory/supabaseStore";
import type { EmbeddingPort } from "@/evidence/embedding";
import { memoryOptions, runAgentMemoryContract, type MemoryContract } from "./memoryContract";

const USER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

describe("in-memory layered memory", () => {
  runAgentMemoryContract("in-memory", (embed): MemoryContract => {
    const table = createMemoryTable();
    return {
      embed,
      store: createInMemoryAgentMemoryStore({ ...memoryOptions(USER, embed), table }),
      other: createInMemoryAgentMemoryStore({ ...memoryOptions(OTHER, embed), table }),
    };
  });
});

describe("supabase layered memory", () => {
  runAgentMemoryContract("supabase", (embed) => {
    const tables = createTables();
    return {
      embed,
      store: createSupabaseAgentMemoryStore({
        ...memoryOptions(USER, embed),
        client: fakeClient(USER, tables) as never,
      }),
      other: createSupabaseAgentMemoryStore({
        ...memoryOptions(OTHER, embed),
        client: fakeClient(OTHER, tables) as never,
      }),
    };
  });

  it("propose ignores a caller-supplied active status", async () => {
    const tables = createTables();
    const store = createSupabaseAgentMemoryStore({
      ...memoryOptions(USER, { async embed(texts) { return texts.map(() => [1, 0]); } }),
      client: fakeClient(USER, tables) as never,
    });
    const [row] = await store.propose([
      { kind: "preference", content: "tea", structured: { status: "active" } as never },
    ]);
    expect(row?.status).toBe("pending");
  });
});

describe("selectRecalled", () => {
  it("drops hits under the threshold and keeps five", () => {
    const hits = Array.from({ length: 6 }, (_, index) => ({
      id: `id-${index}`,
      userId: USER,
      kind: "other" as const,
      content: "x",
      structured: {},
      confidence: 1,
      status: "active" as const,
      sourceTurnIds: [],
      embedding: null,
      createdAt: "",
      updatedAt: "",
      lastUsedAt: null,
      similarity: index === 0 ? 0.1 : 0.99,
      lexical: false,
    }));
    const selected = selectRecalled(hits);
    expect(selected).toHaveLength(5);
    expect(selected.some((hit) => hit.id === "id-0")).toBe(false);
  });

  it("cosine of a vector with itself is 1", () => {
    const vector = [1, 0, 0];
    expect(cosineSimilarity(vector, vector)).toBe(1);
    expect(parseVector("[1,0,0]")).toEqual([1, 0, 0]);
  });
});

interface Row {
  [key: string]: unknown;
}

function createTables(): { memories: Row[]; marks: Row[] } {
  return { memories: [], marks: [] };
}

function fakeClient(userId: string, tables: { memories: Row[]; marks: Row[] }) {
  return {
    from(name: string) {
      return new Builder(name === "memories" ? tables.memories : tables.marks, userId, name);
    },
    async rpc(fn: string, args: { query_embedding: string | null; query_text: string; k: number }) {
      if (fn !== "recall_memories") return { data: null, error: { message: "unknown rpc" } };
      const queryVector = parseVector(args.query_embedding);
      const rows = tables.memories.filter(
        (row) => row.user_id === userId && row.status === "active",
      );
      const ranked = rows.flatMap((row) => {
        const embedding = parseVector(row.embedding);
        const similarity =
          queryVector && embedding ? cosineSimilarity(queryVector, embedding) : 0;
        const lexical =
          typeof args.query_text === "string" &&
          args.query_text.length > 0 &&
          String(row.content).toLowerCase().includes(args.query_text.toLowerCase());
        if (similarity === 0 && !lexical) return [];
        return [{ id: row.id, similarity, lexical }];
      });
      ranked.sort((a, b) => b.similarity - a.similarity);
      return { data: ranked.slice(0, args.k), error: null };
    },
  };
}

class Builder implements PromiseLike<{ data: unknown; error: null }> {
  private filters: Array<(row: Row) => boolean> = [];
  private op: "select" | "insert" | "update" | "upsert" = "select";
  private payload: Row | null = null;
  private limitN: number | null = null;
  private ordering: { col: string; ascending: boolean } | null = null;
  private mode: "many" | "one" | "maybe" = "many";

  constructor(
    private rows: Row[],
    private userId: string,
    private table: string,
  ) {
    this.filters.push((row) => row.user_id === userId);
  }

  insert(row: Row): this {
    this.op = "insert";
    this.payload = row;
    return this;
  }

  update(row: Row): this {
    this.op = "update";
    this.payload = row;
    return this;
  }

  upsert(row: Row): this {
    this.op = "upsert";
    this.payload = row;
    return this;
  }

  select(): this {
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push((row) => row[column] === value);
    return this;
  }

  neq(column: string, value: unknown): this {
    this.filters.push((row) => row[column] !== value);
    return this;
  }

  in(column: string, values: readonly unknown[]): this {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.ordering = { col: column, ascending: options?.ascending !== false };
    return this;
  }

  limit(count: number): this {
    this.limitN = count;
    return this;
  }

  maybeSingle(): this {
    this.mode = "maybe";
    return this;
  }

  single(): this {
    this.mode = "one";
    return this;
  }

  then<TResult1 = { data: unknown; error: null }, TResult2 = never>(
    onfulfilled?: ((value: { data: unknown; error: null }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    try {
      const value = { data: this.exec(), error: null as null };
      return Promise.resolve(onfulfilled ? onfulfilled(value) : (value as TResult1));
    } catch (error) {
      if (!onrejected) return Promise.reject(error);
      return Promise.resolve(onrejected(error));
    }
  }

  private exec(): unknown {
    if (this.op === "insert" && this.payload) {
      if (this.payload.user_id !== this.userId) {
        throw new Error("rls");
      }
      const row = {
        created_at: this.payload.created_at,
        updated_at: this.payload.updated_at,
        last_used_at: null,
        source_turn_ids: [],
        ...this.payload,
      };
      this.rows.push(row);
      return this.one(row);
    }
    if (this.op === "upsert" && this.payload) {
      const key = this.table === "memories" ? "id" : "user_id";
      const index = this.rows.findIndex((row) => row[key] === this.payload?.[key]);
      if (index >= 0) this.rows[index] = { ...this.rows[index], ...this.payload };
      else this.rows.push({ ...this.payload });
      return null;
    }
    const matched = this.rows.filter((row) => this.filters.every((filter) => filter(row)));
    if (this.op === "update" && this.payload) {
      for (const row of matched) Object.assign(row, this.payload);
      if (this.mode === "many") return null;
      return this.one(matched[0]);
    }
    let selected = matched;
    if (this.ordering) {
      const { col, ascending } = this.ordering;
      selected = [...selected].sort((a, b) => {
        const left = String(a[col] ?? "");
        const right = String(b[col] ?? "");
        return ascending ? left.localeCompare(right) : right.localeCompare(left);
      });
    }
    if (this.limitN !== null) selected = selected.slice(0, this.limitN);
    if (this.mode === "many") return selected;
    return this.one(selected[0]);
  }

  private one(row: Row | undefined): Row | null {
    if (!row && this.mode === "one") throw new Error("no row");
    return row ?? null;
  }
}
