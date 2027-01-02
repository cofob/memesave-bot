// What the code takes from "cloudflare:workers". The native server never builds a Durable Object
// (its bindings are plain objects), so the base classes stay empty.
export class DurableObject {
  constructor(
    readonly ctx: unknown,
    readonly env: unknown,
  ) {}
}
export class WorkerEntrypoint extends DurableObject {}
