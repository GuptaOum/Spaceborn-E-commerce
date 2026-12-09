import type { Router } from 'express';

export const GUARDS = new Set(['requireAuth', 'requireAdmin', 'requireOwner', 'requireGlobalAdmin']);

export interface RouteInfo {
  key: string;
  guarded: boolean;
  chain: string[];
}

type Layer = { name: string; handle: ((...a: unknown[]) => unknown) & { stack?: Layer[] }; route?: { path: string; methods: Record<string, boolean>; stack: Layer[] } };

/** Every route in a router, with the middleware that runs before its handler (router-level `use` included). */
export function scanRoutes(router: Router, label: string, inherited: string[] = []): RouteInfo[] {
  const out: RouteInfo[] = [];
  const before = [...inherited];
  for (const layer of (router as unknown as { stack: Layer[] }).stack) {
    if (layer.route) {
      const chain = [...before, ...layer.route.stack.map((l) => l.name)];
      for (const method of Object.keys(layer.route.methods)) {
        out.push({ key: `${label} ${method.toUpperCase()} ${layer.route.path}`, chain, guarded: chain.some((n) => GUARDS.has(n)) });
      }
    } else if (layer.handle.stack) {
      out.push(...scanRoutes(layer.handle as unknown as Router, `${label} <nested>`, before));
    } else {
      before.push(layer.name);
    }
  }
  return out;
}
