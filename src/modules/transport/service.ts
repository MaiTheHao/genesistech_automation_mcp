import type { ResolvedNode } from "../config/index.ts";
import type { NodeTransport, TransportFactory, TransportServiceOptions } from "./types.ts";
import { createLocalTransport } from "./local.ts";
import { createSshTransport } from "./ssh.ts";

export const defaultTransportFactory: TransportFactory = (node) =>
  node.connection.type === "ssh" ? createSshTransport(node) : createLocalTransport(node);

export class TransportService {
  private factory: TransportFactory;

  constructor(options: TransportServiceOptions = {}) {
    this.factory = options.factory ?? defaultTransportFactory;
  }

  forNode(node: ResolvedNode): NodeTransport {
    return this.factory(node);
  }

  setFactory(factory: TransportFactory): void {
    this.factory = factory;
  }

  reset(): void {
    this.factory = defaultTransportFactory;
  }
}

let current = new TransportService();

export function getTransportService(): TransportService {
  return current;
}

export function setTransportService(service: TransportService): void {
  current = service;
}

export function resetTransportService(): TransportService {
  current = new TransportService();
  return current;
}
