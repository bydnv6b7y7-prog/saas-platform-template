import { AsyncLocalStorage } from "node:async_hooks";

// Local status only. Nothing from an unverified answer crosses this channel.
export const modelResponseProgress = new AsyncLocalStorage<() => void>();
