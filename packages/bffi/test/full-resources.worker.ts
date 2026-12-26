import { loadResources, type Handle } from "./full-resources.native.ts";
import type { FullHandoff } from "../src/runtime/full-classes.ts";

declare const self: Pick<Worker, "onmessage" | "postMessage">;

type Init = { library: string; descriptor: string };
type Request =
  { handoff: FullHandoff; reject?: boolean } | { close: true } | { prepareCallback: true } | { pump: true };

// Replace the single initialization handler once this worker owns its session.
self.onmessage = async ({ data: init }: MessageEvent<Init>) => {
  const { session, call, closeImage } = await loadResources(init.library, init.descriptor);
  const state = { deliveries: 0, waiting: false };

  self.onmessage = async ({ data }: MessageEvent<Request>) => {
    if ("close" in data) {
      const closed = await session.close({ timeoutMs: 1000, pump: session.pump });
      if (closed === "closed") closeImage();
      self.postMessage({ closed });
    } else if ("prepareCallback" in data) {
      const before = call("wait_pending");
      const ticket = session.callbacks.bind("once", (n) => {
        state.deliveries++;
        return Number(n) + 1;
      });
      call("start_wait", ticket, 41, 5000n);
      const deadline = performance.now() + 1000;
      while (call("wait_pending") === before && performance.now() < deadline) await Bun.sleep(1);
      state.waiting = call("wait_pending") !== before;
      self.postMessage({ queued: state.waiting });
    } else if ("pump" in data) {
      const pumped = session.pump();
      const deadline = performance.now() + 1000;
      while (state.waiting && call("wait_status") === 0xffffffff && performance.now() < deadline)
        await Bun.sleep(1);
      const status = state.waiting ? call("wait_status") : null;
      state.waiting = false;
      self.postMessage({ pumped, deliveries: state.deliveries, status });
    } else if (data.reject) {
      let rejected = false;
      try {
        (session.claim(data.handoff) as unknown as Handle).release();
      } catch {
        rejected = true;
      }
      self.postMessage({ rejected });
    } else {
      const acquired = session.claim(data.handoff) as unknown as Handle;
      const value = acquired.next();
      acquired.release();
      let duplicate = false;
      try {
        session.claim(data.handoff);
      } catch {
        duplicate = true;
      }
      self.postMessage({ value, duplicate, callbacks: session.registry()?.callbackHandles });
    }
  };
  self.postMessage({ destination: session.destination() });
};
