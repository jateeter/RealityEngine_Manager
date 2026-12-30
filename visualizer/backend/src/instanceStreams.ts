/** One upstream per viewed instance; explicit bindings never fall back. */
export interface StreamTarget { id: string; re_url: string }
export interface StreamViewer { readyState: number; send(data: string): void }
export type OpenStream = (target: StreamTarget, emit: (data: unknown) => void) => () => void;

export class InstanceStreams {
  private viewers = new Map<StreamViewer, { requested: string | null; actual: string | null }>();
  private groups = new Map<string, { target: StreamTarget; viewers: Set<StreamViewer>; stop: () => void }>();
  constructor(private resolve: (id: string | null) => StreamTarget | null, private open: OpenStream) {}

  attach(viewer: StreamViewer, requested: string | null): void {
    this.detach(viewer);
    this.viewers.set(viewer, { requested, actual: null });
    this.bind(viewer);
  }
  private bind(viewer: StreamViewer): void {
    const binding = this.viewers.get(viewer);
    if (!binding) return;
    const target = this.resolve(binding.requested);
    const old = binding.actual ? this.groups.get(binding.actual) : undefined;
    if (target && old?.target.id === target.id && old.target.re_url === target.re_url) return;
    this.release(viewer, binding.actual);
    binding.actual = null;
    if (!target) {
      if (viewer.readyState === 1) viewer.send(JSON.stringify({ type: 'engine-unavailable', engineId: binding.requested }));
      return;
    }
    let group = this.groups.get(target.id);
    if (group && group.target.re_url !== target.re_url) {
      this.groups.delete(target.id);
      group.stop();
      for (const peer of group.viewers) { const b = this.viewers.get(peer); if (b) b.actual = null; }
      group = undefined;
    }
    if (!group) {
      const created = { target: { ...target }, viewers: new Set<StreamViewer>(), stop: () => {} };
      group = created;
      this.groups.set(target.id, created);
      try { created.stop = this.open(target, data => {
        // Callbacks from closed/replaced generations cannot reach new viewers.
        if (this.groups.get(target.id) !== created) return;
        const message = JSON.stringify(data);
        for (const client of created.viewers) if (client.readyState === 1) client.send(message);
      }); } catch {
        this.groups.delete(target.id);
        if (viewer.readyState === 1) viewer.send(JSON.stringify({ type: 'engine-unavailable', engineId: target.id }));
        return;
      }
    }
    group.viewers.add(viewer); binding.actual = target.id;
  }
  private release(viewer: StreamViewer, id: string | null): void {
    const group = id ? this.groups.get(id) : undefined;
    if (!group) return;
    group.viewers.delete(viewer);
    if (!group.viewers.size) { this.groups.delete(id!); group.stop(); }
  }
  detach(viewer: StreamViewer): void {
    this.release(viewer, this.viewers.get(viewer)?.actual ?? null);
    this.viewers.delete(viewer);
  }
  refresh(): void { for (const viewer of this.viewers.keys()) this.bind(viewer); }
  broadcast(data: unknown): void {
    const message = JSON.stringify(data);
    for (const viewer of this.viewers.keys()) if (viewer.readyState === 1) viewer.send(message);
  }
  snapshot(): Array<{ id: string; viewers: number }> {
    return [...this.groups.values()].map(g => ({ id: g.target.id, viewers: g.viewers.size }));
  }
  close(): void {
    const groups = [...this.groups.values()]; this.groups.clear(); this.viewers.clear();
    for (const group of groups) group.stop();
  }
}
