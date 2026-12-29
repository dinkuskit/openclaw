import type { PluginContext } from "emdash/plugin";

export const SANDBOX_BRIDGE_LIMIT = 30;
export const BRIDGE_BUDGET_SAFE_CEILING = 27;
export const BRIDGE_BUDGET_EXHAUSTED_SYMBOL = Symbol.for(
  "dinkuskit.openclaw.bridgeBudgetExhausted",
);

const METERED_NAMESPACES = new Set([
  "storage",
  "kv",
  "settings",
  "http",
  "email",
  "cron",
  "log",
  "users",
  "media",
  "content",
  "schema",
  "taxonomies",
  "bylines",
  "redirects",
  "comments",
]);

const ALLOWED_METADATA_KEYS = new Set(["plugin", "site", "url", "then"]);

export type BudgetExhaustionReason = "limit_exceeded" | "reservation_exceeded";

export interface BridgeBudgetErrorDetails {
  operation: string;
  spent: number;
  reserved: number;
  limit: number;
  requested: number;
  reason: BudgetExhaustionReason;
}

export class BridgeBudgetExhaustedError extends Error {
  readonly [BRIDGE_BUDGET_EXHAUSTED_SYMBOL] = true;
  readonly operation: string;
  readonly spent: number;
  readonly reserved: number;
  readonly limit: number;
  readonly requested: number;
  readonly reason: BudgetExhaustionReason;

  constructor(message: string, details: BridgeBudgetErrorDetails) {
    super(message);
    this.name = "BridgeBudgetExhaustedError";
    this.operation = details.operation;
    this.spent = details.spent;
    this.reserved = details.reserved;
    this.limit = details.limit;
    this.requested = details.requested;
    this.reason = details.reason;
  }
}

export function isBridgeBudgetExhaustedError(
  err: unknown,
): err is BridgeBudgetExhaustedError {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as Record<symbol, unknown>)[BRIDGE_BUDGET_EXHAUSTED_SYMBOL] === true
  );
}

export function rethrowIfBudgetExhausted(err: unknown): void {
  if (isBridgeBudgetExhaustedError(err)) {
    throw err;
  }
}

function assertNonNegativeSafeInt(value: number, name: string, max?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer (got ${String(value)})`);
  }
  if (max !== undefined && value > max) {
    throw new RangeError(`${name} (${value}) exceeds maximum (${max})`);
  }
  return value;
}

export interface BridgeBudgetReservationResult<T> {
  ok: true;
  value: T;
}

export interface BridgeBudgetDeferredResult {
  ok: false;
  reason: "insufficient_budget";
  needed: number;
  available: number;
}

export interface BridgeBudgetScope {
  readonly ctx: PluginContext;
  remaining(): number;
  tryReserve(amount: number, scopeLabel?: string): BridgeBudgetScope | null;
  use<T>(fn: (scope: BridgeBudgetScope) => Promise<T>): Promise<T>;
  release(): void;
  asGate(): BridgeBudgetGate;
}

export interface BridgeBudgetGate {
  readonly ctx: PluginContext;
  readonly spent: number;
  readonly reserved: number;
  readonly limit: number;
  readonly calls: readonly string[];
  remainingUnreserved(): number;
  remainingTotal(): number;
  safeRemaining(ceiling?: number): number;
  canAfford(cost: number): boolean;
  tryReserve(amount: number, scopeLabel?: string): BridgeBudgetScope | null;
  withReservation<T>(
    amount: number,
    scopeLabel: string,
    fn: (scope: BridgeBudgetScope) => Promise<T>,
  ): Promise<BridgeBudgetReservationResult<T> | BridgeBudgetDeferredResult>;
  assertWithinBudget(): void;
}

function wrapNamespace<T extends object>(
  target: T,
  namespaceName: string,
  charge: (operation: string) => void,
): T {
  const fnCache = new Map<string | symbol, unknown>();
  return new Proxy(target, {
    get(obj, prop) {
      if (typeof prop === "symbol") {
        return Reflect.get(obj, prop, obj);
      }
      const value = Reflect.get(obj, prop, obj);
      if (value === undefined || value === null) {
        return value;
      }
      if (typeof value === "function") {
        let wrapped = fnCache.get(prop);
        if (!wrapped) {
          wrapped = (...args: unknown[]) => {
            charge(`${namespaceName}.${prop}`);
            return Reflect.apply(value as (...a: unknown[]) => unknown, obj, args);
          };
          fnCache.set(prop, wrapped);
        }
        return wrapped;
      }
      return value;
    },
  });
}

function wrapStorageNamespace(
  storage: Record<string, unknown>,
  charge: (operation: string) => void,
): Record<string, unknown> {
  const collectionCache = new Map<string, unknown>();
  return new Proxy(storage, {
    get(obj, prop) {
      if (typeof prop === "symbol") {
        return Reflect.get(obj, prop, obj);
      }
      const col = Reflect.get(obj, prop, obj);
      if (col === undefined || col === null) {
        return col;
      }
      if (typeof col === "function") {
        let wrapped = collectionCache.get(prop);
        if (!wrapped) {
          wrapped = (...args: unknown[]) => {
            charge(`storage.${prop}`);
            return Reflect.apply(col as (...a: unknown[]) => unknown, obj, args);
          };
          collectionCache.set(prop, wrapped);
        }
        return wrapped;
      }
      if (typeof col === "object") {
        let wrapped = collectionCache.get(prop);
        if (!wrapped) {
          wrapped = wrapNamespace(col as Record<string, unknown>, `storage.${prop}`, charge);
          collectionCache.set(prop, wrapped);
        }
        return wrapped;
      }
      return col;
    },
  });
}

function createMeteredContextProxy(
  rawCtx: PluginContext,
  label: string,
  charge: (operation: string) => void,
): PluginContext {
  const nsCache = new Map<string, unknown>();
  const rawObj = rawCtx as unknown as Record<string, unknown>;
  return new Proxy(rawCtx, {
    get(obj, prop) {
      if (typeof prop === "symbol") {
        return Reflect.get(obj, prop, obj);
      }
      if (prop === "then") {
        return undefined;
      }
      if (ALLOWED_METADATA_KEYS.has(prop)) {
        const val = Reflect.get(rawObj, prop, rawObj);
        return typeof val === "function"
          ? (...args: unknown[]) => Reflect.apply(val as (...a: unknown[]) => unknown, rawObj, args)
          : val;
      }
      if (!METERED_NAMESPACES.has(prop)) {
        throw new Error(`${label}: unknown or un-metered bridge surface "${prop}"`);
      }
      const target = Reflect.get(rawObj, prop, rawObj);
      if (target === undefined || target === null) {
        return target;
      }
      if (typeof target !== "object") {
        throw new Error(`${label}: invalid bridge namespace "${prop}"`);
      }
      let cached = nsCache.get(prop);
      if (!cached) {
        cached =
          prop === "storage"
            ? wrapStorageNamespace(target as Record<string, unknown>, charge)
            : wrapNamespace(target as Record<string, unknown>, prop, charge);
        nsCache.set(prop, cached);
      }
      return cached;
    },
  });
}

export function createBridgeBudgetGate(
  rawCtx: PluginContext,
  options?: { limit?: number; label?: string },
): BridgeBudgetGate {
  const limit = assertNonNegativeSafeInt(
    options?.limit ?? SANDBOX_BRIDGE_LIMIT,
    "limit",
    SANDBOX_BRIDGE_LIMIT,
  );
  const label = options?.label ?? "openclaw";

  let spent = 0;
  let activeReserved = 0;
  let firstError: BridgeBudgetExhaustedError | null = null;
  const calls: string[] = [];

  const recordOverflow = (
    operation: string,
    reason: BudgetExhaustionReason,
    requested: number,
  ): never => {
    const err = new BridgeBudgetExhaustedError(
      reason === "reservation_exceeded"
        ? `${label}: bridge scope reservation exceeded on ${operation} (spent=${spent}, reserved=${activeReserved}, limit=${limit})`
        : `${label}: sandbox bridge call ${spent + requested} exceeded ${limit} (${operation})`,
      {
        operation,
        spent,
        reserved: activeReserved,
        limit,
        requested,
        reason,
      },
    );
    if (!firstError) {
      firstError = err;
    }
    throw err;
  };

  const chargeUnreserved = (operation: string): void => {
    if (spent + activeReserved + 1 > limit) {
      recordOverflow(operation, activeReserved > 0 && spent + 1 <= limit ? "reservation_exceeded" : "limit_exceeded", 1);
    }
    spent += 1;
    calls.push(operation);
  };

  const rootCtx = createMeteredContextProxy(rawCtx, label, chargeUnreserved);

  const makeScope = (
    initialAmount: number,
    scopeLabel: string,
    onReleaseParent?: (unused: number) => void,
  ): BridgeBudgetScope => {
    let scopeRemaining = initialAmount;
    let released = false;

    const chargeScoped = (operation: string): void => {
      if (released || scopeRemaining < 1) {
        recordOverflow(`${scopeLabel}:${operation}`, "reservation_exceeded", 1);
      }
      scopeRemaining -= 1;
      activeReserved -= 1;
      spent += 1;
      calls.push(operation);
    };

    const scopedCtx = createMeteredContextProxy(rawCtx, `${label}:${scopeLabel}`, chargeScoped);

    const release = (): void => {
      if (released) return;
      released = true;
      const unused = scopeRemaining;
      scopeRemaining = 0;
      if (unused > 0) {
        if (onReleaseParent) {
          onReleaseParent(unused);
        } else {
          activeReserved = Math.max(0, activeReserved - unused);
        }
      }
    };

    const tryReserveChild = (
      childAmount: number,
      childLabel = `${scopeLabel}.child`,
    ): BridgeBudgetScope | null => {
      const needed = assertNonNegativeSafeInt(childAmount, "childReserve");
      if (released || scopeRemaining < needed) {
        return null;
      }
      scopeRemaining -= needed;
      return makeScope(needed, childLabel, unused => {
        if (!released) {
          scopeRemaining += unused;
        } else if (onReleaseParent) {
          onReleaseParent(unused);
        } else {
          activeReserved = Math.max(0, activeReserved - unused);
        }
      });
    };

    const scopeObj: BridgeBudgetScope = {
      ctx: scopedCtx,
      remaining: () => (released ? 0 : scopeRemaining),
      tryReserve: tryReserveChild,
      async use<T>(fn: (scope: BridgeBudgetScope) => Promise<T>): Promise<T> {
        try {
          return await fn(scopeObj);
        } finally {
          release();
        }
      },
      release,
      asGate(): BridgeBudgetGate {
        return {
          ctx: scopedCtx,
          get spent() {
            return spent;
          },
          get reserved() {
            return activeReserved;
          },
          get limit() {
            return limit;
          },
          get calls() {
            return calls;
          },
          remainingUnreserved: () => (released ? 0 : scopeRemaining),
          remainingTotal: () => (released ? 0 : scopeRemaining),
          safeRemaining: (ceiling = BRIDGE_BUDGET_SAFE_CEILING) => {
            if (released) return 0;
            const c = assertNonNegativeSafeInt(ceiling, "ceiling", SANDBOX_BRIDGE_LIMIT);
            const otherReserved = Math.max(0, activeReserved - scopeRemaining);
            return Math.max(0, Math.min(scopeRemaining, c - spent - otherReserved));
          },
          canAfford: (cost: number) => {
            const needed = assertNonNegativeSafeInt(cost, "cost");
            return !released && scopeRemaining >= needed;
          },
          tryReserve: tryReserveChild,
          async withReservation<T>(
            amount: number,
            childLabel: string,
            fn: (sub: BridgeBudgetScope) => Promise<T>,
          ): Promise<BridgeBudgetReservationResult<T> | BridgeBudgetDeferredResult> {
            const needed = assertNonNegativeSafeInt(amount, "reserve");
            const sub = tryReserveChild(needed, childLabel);
            if (!sub) {
              return {
                ok: false,
                reason: "insufficient_budget",
                needed,
                available: released ? 0 : scopeRemaining,
              };
            }
            const value = await sub.use(fn);
            return { ok: true, value };
          },
          assertWithinBudget: () => {
            if (firstError) throw firstError;
            if (spent > limit) {
              recordOverflow("assertWithinBudget", "limit_exceeded", 0);
            }
          },
        };
      },
    };

    return scopeObj;
  };

  const gate: BridgeBudgetGate = {
    ctx: rootCtx,
    get spent() {
      return spent;
    },
    get reserved() {
      return activeReserved;
    },
    get limit() {
      return limit;
    },
    get calls() {
      return calls;
    },
    remainingUnreserved() {
      return Math.max(0, limit - spent - activeReserved);
    },
    remainingTotal() {
      return Math.max(0, limit - spent);
    },
    safeRemaining(ceiling = BRIDGE_BUDGET_SAFE_CEILING) {
      const c = assertNonNegativeSafeInt(ceiling, "ceiling", SANDBOX_BRIDGE_LIMIT);
      return Math.max(0, Math.min(gate.remainingUnreserved(), c - spent - activeReserved));
    },
    canAfford(cost: number) {
      const needed = assertNonNegativeSafeInt(cost, "cost");
      return gate.remainingUnreserved() >= needed;
    },
    tryReserve(amount: number, scopeLabel = "scope") {
      const needed = assertNonNegativeSafeInt(amount, "reserve");
      if (gate.remainingUnreserved() < needed) {
        return null;
      }
      activeReserved += needed;
      return makeScope(needed, scopeLabel);
    },
    async withReservation<T>(
      amount: number,
      scopeLabel: string,
      fn: (scope: BridgeBudgetScope) => Promise<T>,
    ): Promise<BridgeBudgetReservationResult<T> | BridgeBudgetDeferredResult> {
      const needed = assertNonNegativeSafeInt(amount, "reserve");
      const scope = gate.tryReserve(needed, scopeLabel);
      if (!scope) {
        return {
          ok: false,
          reason: "insufficient_budget",
          needed,
          available: gate.remainingUnreserved(),
        };
      }
      const value = await scope.use(fn);
      return { ok: true, value };
    },
    assertWithinBudget() {
      if (firstError) {
        throw firstError;
      }
      if (spent > limit) {
        recordOverflow("assertWithinBudget", "limit_exceeded", 0);
      }
    },
  };

  return gate;
}
