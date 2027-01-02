import { AsyncLocalStorage } from "node:async_hooks";

export const requestSignal = new AsyncLocalStorage<AbortSignal>();
