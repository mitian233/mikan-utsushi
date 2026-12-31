/// <reference lib="es2023.array" />
import type { Env as WorkerEnv } from "../../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends Pick<WorkerEnv, "GROUP_CHAT_AGENT"> {}
  }
}
