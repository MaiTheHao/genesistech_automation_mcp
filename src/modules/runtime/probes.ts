import type { ResolvedNode } from "../config/index.ts";
import { shQuote } from "../transport/index.ts";

export interface NormalizedProbe {
  path: string;
  accept: number[];
}

export const DEFAULT_PROBES: ReadonlyArray<NormalizedProbe> = [
  { path: "/", accept: [200] },
];

export function normalizeProbes(node: ResolvedNode): NormalizedProbe[] {
  const probes =
    node.probes && node.probes.length > 0 ? node.probes : DEFAULT_PROBES;
  return probes.map((probe) => ({
    path: probe.path.startsWith("/") ? probe.path : `/${probe.path}`,
    accept: probe.accept && probe.accept.length > 0 ? [...probe.accept] : [200],
  }));
}

export function probeCommand(httpPort: number, probePath: string): string {
  const normalized = probePath.startsWith("/") ? probePath : `/${probePath}`;
  const url = shQuote(`http://127.0.0.1:${httpPort}${normalized}`);
  return `curl -sS -o /dev/null -w '%{http_code}' --max-time 4 ${url} 2>/dev/null || echo 000`;
}
