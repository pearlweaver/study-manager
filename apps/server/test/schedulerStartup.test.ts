import { describe, expect, it, vi } from "vitest";

const sent: { name: string; options?: Record<string, unknown> }[] = [];
const works: Record<string, () => Promise<void>> = {};
vi.mock("pg-boss", () => ({
  default: class {
    on() {}
    async start() {}
    async createQueue() {}
    async schedule() {}
    async work(name: string, ...args: unknown[]) {
      works[name] = args.at(-1) as () => Promise<void>;
    }
    async send(name: string, _data: unknown, options?: Record<string, unknown>) {
      sent.push({ name, options });
      return null;
    }
  },
}));

const { startScheduler } = await import("../src/jobs/scheduler.ts");

describe("startup jobs", () => {
  it("are singletons so replicas do not repeat them", async () => {
    const counts = { connections: 2, imported: 3, removed: 1, failed: 0 };
    const syncAll = vi.fn(async () => counts);
    const info = vi.fn();
    const log = { error() {}, info } as never;
    const services = {
      search: { pending: async () => [] },
      calendar: { refreshAll: async () => {} },
      files: { purge: async () => 0 },
      activity: { prune: async () => 0 },
      googleClassroom: { syncAll },
    } as never;
    await startScheduler("postgres://unused", services, log);

    expect(sent.map((job) => job.name)).toEqual(["feeds-refresh", "index-missing", "google-classroom-sync"]);
    expect(sent.map((job) => job.options)).toEqual([
      { singletonKey: "startup-feeds" },
      { singletonKey: "startup-index" },
      { singletonKey: "startup-google-sync" },
    ]);
    await works["google-classroom-sync"]!();
    expect(syncAll).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(counts, "google classroom synced");
  });
});
