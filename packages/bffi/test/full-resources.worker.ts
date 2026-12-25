import { loadResources, type Handle } from "./full-resources.native.ts";
import type { FullHandoff } from "../src/runtime/full-classes.ts";

type Init = { library: string; descriptor: string };
type Request = { handoff: FullHandoff; reject?: boolean } | { close: true } |
  { prepareCallback: true } | { pump: true };

self.onmessage = async ({ data }: MessageEvent<Init>) => {
  const { session, call, closeImage } = await loadResources(data.library, data.descriptor);
  let deliveries = 0;
  let waiting = false;

  self.onmessage = async ({ data }: MessageEvent<Request>) => {
    if ("close" in data) {
      const closed = await session.close({ timeoutMs: 1000, pump: session.pump });
      if (closed === "closed") closeImage();
      self.postMessage({ closed });
    } else if ("prepareCallback" in data) {
      const before = call("wait_pending");
      const ticket = session.callbacks.bind("once", n => { deliveries++; return Number(n) + 1; });
      call("start_wait", ticket, 41, 5000n);
      const deadline = performance.now() + 1000;
      while (call("wait_pending") === before && performance.now() < deadline) await Bun.sleep(1);
      waiting = call("wait_pending") !== before;
      self.postMessage({ queued: waiting });
    } else if ("pump" in data) {
      const pumped = session.pump();
      const deadline = performance.now() + 1000;
      while (waiting && call("wait_status") === 0xffffffff && performance.now() < deadline) await Bun.sleep(1);
      const status = waiting ? call("wait_status") : null;
      waiting = false;
      self.postMessage({ pumped, deliveries, status });
    } else if (data.reject) {
      let rejected = false;
      try { (session.claim(data.handoff) as unknown as Handle).release(); } catch { rejected = true; }
      self.postMessage({ rejected });
    } else {
      const acquired = session.claim(data.handoff) as unknown as Handle;
      const value = acquired.next();
      acquired.release();
      let duplicate = false;
      try { session.claim(data.handoff); } catch { duplicate = true; }
      self.postMessage({ value, duplicate, callbacks: session.registry()?.callbackHandles });
    }
  };
  self.postMessage({ destination: session.destination() });
};
