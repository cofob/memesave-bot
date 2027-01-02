import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

type Options = { url: string; collection: string; apiKey?: string };
type Payload = { id: string; namespace: string; metadata?: VectorizeVector["metadata"] };
type Point = { id: string; payload: Payload; vector: number[] };
const dimensions = 1536;

export function qdrantOptions(env: NodeJS.ProcessEnv): Options {
  const { QDRANT_URL, QDRANT_COLLECTION = "memesave-memes", QDRANT_API_KEY } = env;
  if (!QDRANT_URL) throw new Error("Set QDRANT_URL");
  return { url: QDRANT_URL, collection: QDRANT_COLLECTION, apiKey: QDRANT_API_KEY };
}

// A stable UUIDv8 allows get/delete by the original Vectorize ID without a second database.
const pointId = (id: string) => {
  const bytes = createHash("sha256").update(id).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export class Qdrant {
  private base: string;
  private options: Options;
  private transport: typeof fetch;

  constructor(options: Options, transport = globalThis.fetch) {
    this.options = options;
    this.transport = transport;
    this.base = `${options.url.replace(/\/$/, "")}/collections/${encodeURIComponent(options.collection)}`;
  }

  private async call<T>(path: string, method: string, body?: unknown, absent = false): Promise<T | null> {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (this.options.apiKey) headers.set("api-key", this.options.apiKey);
    const res = await this.transport(this.base + path, {
      method, headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      if (absent && res.status === 404) return null;
      throw new Error(`Qdrant HTTP ${res.status} ${res.statusText}`);
    }
    const value = await res.json() as { result: T; status: unknown };
    if (value.status !== "ok" || value.result === undefined) throw new Error("Invalid Qdrant response");
    return value.result;
  }

  async initialize() {
    type Info = { config: { params: { vectors: { size: number; distance: string } } }; payload_schema: Record<string, { data_type: string }> };
    const info = await this.call<Info>("", "GET", undefined, true);
    if (info) {
      const v = info.config.params.vectors;
      if (v.size !== dimensions || v.distance.toLowerCase() !== "cosine") throw new Error("Incompatible Qdrant collection");
    } else await this.call("", "PUT", { vectors: { size: dimensions, distance: "Cosine" } });
    if (info?.payload_schema.namespace?.data_type !== "keyword") {
      await this.call("/index?wait=true", "PUT", { field_name: "namespace", field_schema: "keyword" });
    }
  }

  async upsert(vectors: VectorizeVector[]) {
    if (!vectors.length) return { mutationId: "" };
    const result = await this.call<{ operation_id: number }>("/points?wait=true", "PUT", {
      points: vectors.map((v) => ({
        id: pointId(v.id), vector: Array.from(v.values),
        payload: { id: v.id, namespace: v.namespace ?? "", metadata: v.metadata },
      })),
    });
    return { mutationId: String(result!.operation_id) };
  }

  async deleteByIds(ids: string[]) {
    if (!ids.length) return { mutationId: "" };
    const result = await this.call<{ operation_id: number }>("/points/delete?wait=true", "POST", { points: ids.map(pointId) });
    return { mutationId: String(result!.operation_id) };
  }

  async getByIds(ids: string[]): Promise<VectorizeVector[]> {
    if (!ids.length) return [];
    const points = await this.call<Point[]>("/points", "POST", { ids: ids.map(pointId), with_payload: true, with_vector: true });
    const byId = new Map(points!.map(({ payload, vector }) => [payload.id, { ...payload, values: vector }]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  async query(vector: number[] | Float32Array | Float64Array, options: VectorizeQueryOptions = {}): Promise<VectorizeMatches> {
    const metadata = options.returnMetadata === true || options.returnMetadata === "all" || options.returnMetadata === "indexed";
    if (options.filter) throw new Error("Native vector queries only support namespace filtering");
    const filter = { must: [{ key: "namespace", match: { value: options.namespace ?? "" } }] };
    const result = await this.call<{ points: (Point & { score: number })[] }>("/points/query", "POST", {
      query: Array.from(vector), filter, limit: options.topK ?? 5,
      with_payload: metadata ? true : ["id", "namespace"], with_vector: options.returnValues ?? false,
    });
    const matches = result!.points.map(({ payload, vector, score }) => ({
      id: payload.id, namespace: payload.namespace, score,
      ...(metadata && { metadata: payload.metadata }), ...(options.returnValues && { values: vector }),
    }));
    return { matches, count: matches.length };
  }

  async count() {
    return (await this.call<{ count: number }>("/points/count", "POST", { exact: true }))!.count;
  }
}

export async function importVectors(qdrant: Qdrant, source: string) {
  await qdrant.initialize();
  if (await qdrant.count()) throw new Error("Vector import requires an empty collection");
  const input = createReadStream(source);
  const lines = createInterface({ input, crlfDelay: Infinity });
  let count = 0;
  let batch: VectorizeVector[] = [];
  const samples: VectorizeVector[] = [];
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const v = JSON.parse(line) as VectorizeVector;
      if (!v || typeof v.id !== "string" || !v.id || typeof v.namespace !== "string" ||
          !Array.isArray(v.values) || v.values.length !== dimensions || !v.values.every(Number.isFinite)) {
        throw new Error(`Invalid vector at record ${count + 1}`);
      }
      if (count % 1024 === 0) samples.push(v);
      count++;
      batch.push(v);
      if (batch.length === 128) {
        await qdrant.upsert(batch);
        batch = [];
      }
    }
    await qdrant.upsert(batch);
  } finally {
    lines.close();
    input.destroy();
  }
  if (count !== await qdrant.count()) throw new Error("Vector count mismatch");
  const imported = await qdrant.getByIds(samples.map((v) => v.id));
  const ok = samples.every((source, i) => {
    const v = imported[i];
    if (!v || v.id !== source.id || v.namespace !== source.namespace || !isDeepStrictEqual(v.metadata, source.metadata)) return false;
    const values = Array.from(source.values);
    // Qdrant stores unit vectors for cosine collections.
    const norm = Math.hypot(...values) || 1;
    return v.values.length === dimensions && Array.from(v.values).every((n, j) => Math.abs(n - values[j] / norm) < 0.00001);
  });
  if (!ok) throw new Error("Vector sample mismatch");
  return { imported: count, sampled: samples.length };
}

export async function runImportVectors(args: string[]) {
  try {
    const [source, ...rest] = args;
    if (!source || rest.length) throw new Error("Usage: node native/qdrant.ts SOURCE.ndjson");
    console.log(await importVectors(new Qdrant(qdrantOptions(process.env)), source));
  } catch (error) {
    console.error("Vector import failed:", error instanceof SyntaxError ? "Invalid NDJSON" : (error as Error).message);
    process.exitCode = 1;
  }
}

if (import.meta.main) await runImportVectors(process.argv.slice(2));
