export type UnpatchFn = () => void;

/**
 * Chain-safe prototype/method patcher.
 * If another plugin patches the same method after us, disabling turns our
 * wrapper into a zero-branch pass-through instead of clobbering the chain.
 */
export function patchMethod<T extends object, K extends keyof T>(
  target: T | null | undefined,
  key: K,
  factory: (orig: (...args: any[]) => any) => (...args: any[]) => any
): UnpatchFn {
  if (!target) return () => {};
  const orig = target[key];
  if (typeof orig !== "function") return () => {};

  let active = true;
  const wrapped = factory(orig as (...args: any[]) => any);

  const proxy = function (this: any, ...args: any[]) {
    if (!active) return (orig as (...args: any[]) => any).apply(this, args);
    return wrapped.apply(this, args);
  };

  (target as any)[key] = proxy;

  return () => {
    if (!active) return;
    active = false;
    if ((target as any)[key] === proxy) {
      (target as any)[key] = orig;
    }
  };
}

export class PatchGroup {
  private unpatches: UnpatchFn[] = [];

  patch<T extends object, K extends keyof T>(
    target: T | null | undefined,
    key: K,
    factory: (orig: (...args: any[]) => any) => (...args: any[]) => any
  ): boolean {
    if (!target || typeof target[key] !== "function") return false;
    this.unpatches.push(patchMethod(target, key, factory));
    return true;
  }

  add(fn: UnpatchFn): void {
    this.unpatches.push(fn);
  }

  restoreAll(): void {
    for (let i = this.unpatches.length - 1; i >= 0; i--) {
      this.unpatches[i]();
    }
    this.unpatches.length = 0;
  }
}
