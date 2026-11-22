type Listener = (msg: any) => void;

/** Tiny pub/sub between server modules and connected browser clients. */
export class Bus {
  private clients = new Set<Listener>();
  private hooks = new Map<string, Set<(payload: any) => void>>();

  addClient(fn: Listener) {
    this.clients.add(fn);
    return () => this.clients.delete(fn);
  }
  get clientCount() {
    return this.clients.size;
  }
  broadcast(msg: any) {
    for (const c of this.clients) c(msg);
  }
  on(event: string, fn: (payload: any) => void) {
    if (!this.hooks.has(event)) this.hooks.set(event, new Set());
    this.hooks.get(event)!.add(fn);
    return () => this.hooks.get(event)?.delete(fn);
  }
  emit(event: string, payload?: any) {
    for (const h of this.hooks.get(event) ?? []) h(payload);
  }
}
