import type { Contract, Projection } from "../codegen/full.ts";
import { fullStatusError, fullTransportError, type FullSlot, type makeFullSync } from "./full-sync.ts";

type Row = Projection["rows"][number];
type Class = Contract["classes"][number];
type Sync = ReturnType<typeof makeFullSync>;
type TicketResult = (owner: bigint, ticket: bigint, out: FullSlot, err: FullSlot) => number;
type TicketRelease = (owner: bigint, ticket: bigint, err: FullSlot) => number;

export interface FullClassTransport {
  release: TicketRelease;
  clone?: TicketResult;
  retain?: TicketResult;
  downgrade?: TicketResult;
  upgrade?: TicketResult;
  weakRelease?: TicketRelease;
  export?(owner: bigint, ticket: bigint, target: bigint, mode: number, out: FullSlot, err: FullSlot): number;
  import?: TicketResult;
  revokeExport?: TicketRelease;
  acquire?(owner: bigint, classIndex: number, out: FullSlot, err: FullSlot): number;
  return?: TicketRelease;
}

declare const destinationBrand: unique symbol;
declare const handoffBrand: unique symbol;
export interface FullDestination {
  readonly [destinationBrand]: true;
  readonly process: number;
  readonly contract: string;
  readonly owner: bigint;
}
export interface FullHandoff {
  readonly [handoffBrand]: true;
  readonly destination: FullDestination;
  readonly classId: string;
  readonly ticket: bigint;
}

function controlMissing(): never {
  throw new TypeError("missing full-1 class control");
}
function unknown(error: unknown) {
  return (
    typeof error === "object" && error !== null && "outcomeUnknown" in error && error.outcomeUnknown === true
  );
}
function code(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}
function positive(value: unknown): value is bigint {
  return typeof value === "bigint" && value > 0n && value <= 0xffffffffffffffffn;
}

export function fullClasses(
  contract: Contract,
  rows: readonly Row[],
  native: FullClassTransport | undefined,
  owner: bigint,
  sync: Sync,
  run: <T>(work: () => T) => T,
  deliver: (row: Row, args: readonly unknown[], self: bigint) => unknown,
) {
  type Wrapper = { [key: string]: unknown; [Symbol.dispose](): void };
  type Resource = { alive: boolean };
  const live = new Set<Resource>();
  const wanted = (target: unknown): target is FullDestination => {
    if (!target || typeof target !== "object") return false;
    const dto = target as Partial<FullDestination>;
    return dto.process === process.pid && dto.contract === contract.contractHash && positive(dto.owner);
  };
  function destination(): FullDestination {
    return run(
      () =>
        Object.freeze({ process: process.pid, contract: contract.contractHash, owner }) as FullDestination,
    );
  }
  function checkAlive(state: Resource) {
    if (!state.alive) throw fullStatusError(4, "sync.call", { message: "instance was released" });
  }
  function retire(state: Resource) {
    state.alive = false;
    live.delete(state);
  }
  function managed() {
    const state = { alive: true };
    live.add(state);
    return state;
  }
  function result(invoke: (out: FullSlot, err: FullSlot) => number, stage = "sync.call") {
    const response = sync.control(stage, invoke);
    if (response.kind !== "value") throw fullTransportError(stage, "unexpected class control result", true);
    return response.value;
  }
  function ticket(invoke: (out: FullSlot, err: FullSlot) => number, stage = "sync.call") {
    const raw = result(invoke, stage);
    if (raw === 0n) throw fullTransportError(stage, "missing class ticket", true);
    return raw;
  }
  const controls = () => native ?? controlMissing();

  function release(state: Resource, raw: bigint, control: TicketRelease, pool = false) {
    if (!state.alive) return;
    run(() => {
      try {
        sync.control(
          pool ? "pool.admit" : "sync.call",
          (_out, err) => control(owner, raw, err),
          pool ? { alternateStage: "pool.reset", failure: { kind: "converted" } } : undefined,
        );
        retire(state);
      } catch (error) {
        if (
          unknown(error) ||
          code(error) === 4 ||
          (pool &&
            ((error as { stage?: string })?.stage === "pool.reset" ||
              (error as { detailUnavailable?: boolean })?.detailUnavailable === true))
        )
          retire(state);
        throw error;
      }
    });
  }

  const empty: readonly unknown[] = [];
  const shapes = contract.classes.map((klass: Class, classIndex: number) => {
    const members = rows.filter((row) => row.classIndex === classIndex && row.row.receiver !== "none");
    const callable = members.find((row) => row.row.name === "invoke");
    const getterIds = new Set(klass.getters.map((getter) => getter.id));
    const reads = new Map(
      members
        .filter((r) => getterIds.has(r.row.id) && contract.profile === "fast-1")
        .map((r) => [r, sync.bindGetter(r)]),
    );
    return { members, callable, getterIds, reads };
  });
  function wrap(classIndex: number, klass: Class, raw: bigint): Wrapper {
    const state = managed();
    const use = <T>(work: () => T) =>
      run(() => {
        checkAlive(state);
        return work();
      });
    const invoke = (row: Row, args: readonly unknown[]) =>
      use(() => {
        try {
          const read = shape?.reads.get(row);
          if (read) return read(raw);
          return row.row.mode === "sync"
            ? sync.frameCall(row, args, raw, () => {
                if (row.row.receiver === "take" || row.row.receiver === "box") retire(state);
              })
            : deliver(row, args, raw);
        } catch (error) {
          if (unknown(error)) retire(state);
          throw error;
        }
      });
    const shape = shapes[classIndex];
    if (!shape) throw new TypeError("unknown class");
    const { members, callable, getterIds } = shape;
    const wrapper = (
      klass.flavor === "callable" && callable
        ? (...args: unknown[]) => invoke(callable, args)
        : Object.create(null)
    ) as Wrapper;
    const drop = () =>
      release(
        state,
        raw,
        klass.pool ? (controls().return ?? controlMissing()) : controls().release,
        !!klass.pool,
      );
    Object.defineProperties(wrapper, {
      release: { value: drop, enumerable: true },
      [Symbol.dispose]: { value: drop },
    });
    for (const row of members) {
      Object.defineProperty(
        wrapper,
        row.row.name,
        getterIds.has(row.row.id)
          ? { get: () => invoke(row, empty) }
          : { value: (...args: unknown[]) => invoke(row, args) },
      );
    }
    const other = (op: TicketResult | undefined) =>
      wrap(
        classIndex,
        klass,
        ticket((out, err) => (op ?? controlMissing())(owner, raw, out, err)),
      );
    if (klass.clone)
      Object.defineProperty(wrapper, "clone", { value: () => use(() => other(controls().clone)) });
    if (klass.ownership === "shared") {
      const exportTo = (target: FullDestination, move: boolean) =>
        use(() => {
          if (!wanted(target) || target.owner === owner) throw new TypeError("invalid Worker destination");
          try {
            const pending = ticket((out, err) =>
              (controls().export ?? controlMissing())(owner, raw, target.owner, Number(move), out, err),
            );
            if (move) retire(state);
            return Object.freeze({
              destination: Object.freeze({
                process: target.process,
                contract: target.contract,
                owner: target.owner,
              }),
              classId: klass.id,
              ticket: pending,
            }) as FullHandoff;
          } catch (error) {
            if (move && unknown(error)) retire(state);
            throw error;
          }
        });
      Object.defineProperties(wrapper, {
        retain: { value: () => use(() => other(controls().retain)) },
        shareTo: { value: (target: FullDestination) => exportTo(target, false) },
        transferTo: { value: (target: FullDestination) => exportTo(target, true) },
        downgrade: {
          value: () =>
            use(() => {
              const weak = ticket((out, err) =>
                (controls().downgrade ?? controlMissing())(owner, raw, out, err),
              );
              const weakState = managed();
              const dropWeak = () => release(weakState, weak, controls().weakRelease ?? controlMissing());
              return Object.freeze({
                upgrade: () =>
                  run(() => {
                    checkAlive(weakState);
                    const upgraded = result((out, err) =>
                      (controls().upgrade ?? controlMissing())(owner, weak, out, err),
                    );
                    return upgraded === 0n ? null : wrap(classIndex, klass, upgraded);
                  }),
                release: dropWeak,
                [Symbol.dispose]: dropWeak,
              });
            }),
        },
      });
    }
    return Object.freeze(wrapper);
  }
  const constructors: Record<string, (...args: unknown[]) => Wrapper> = Object.create(null);
  const pools: Record<string, { acquire(): Wrapper }> = Object.create(null);

  contract.classes.forEach((klass: Class, index) => {
    if (klass.pool) {
      pools[klass.name] = Object.freeze({
        acquire: () =>
          run(() =>
            wrap(
              index,
              klass,
              ticket(
                (out, err) => (controls().acquire ?? controlMissing())(owner, index, out, err),
                "pool.admit",
              ),
            ),
          ),
      });
    } else {
      const row = rows.find(
        (candidate) => candidate.classIndex === index && candidate.row.receiver === "none",
      );
      if (!row) throw new TypeError("missing class constructor");
      constructors[klass.name] = function (...args: unknown[]) {
        return run(() => wrap(index, klass, sync.start(row, args)));
      };
    }
  });
  return {
    constructors: Object.freeze(constructors),
    pools: Object.freeze(pools),
    destination,
    claim(handoff: FullHandoff) {
      return run(() => {
        if (
          !handoff ||
          !wanted(handoff.destination) ||
          handoff.destination.owner !== owner ||
          !positive(handoff.ticket)
        )
          throw new TypeError("invalid handoff destination");
        const index = contract.classes.findIndex(
          (candidate) => candidate.id === handoff.classId && candidate.ownership === "shared",
        );
        const klass = contract.classes[index];
        if (!klass || handoff.ticket >> 48n !== BigInt(index + 1))
          throw new TypeError("invalid handoff class");
        return wrap(
          index,
          klass,
          ticket((out, err) => (controls().import ?? controlMissing())(owner, handoff.ticket, out, err)),
        );
      });
    },
    revokeExport(handoff: FullHandoff) {
      return run(() => {
        if (!handoff || !wanted(handoff.destination) || !positive(handoff.ticket))
          throw new TypeError("invalid handoff");
        result((_out, err) => (controls().revokeExport ?? controlMissing())(owner, handoff.ticket, err));
      });
    },
    retire() {
      for (const state of live) retire(state);
    },
  };
}
