// One Durable Object per site: its queue lives in the object's own SQLite database.
// Every call for a site runs here, one at a time, so leases never hand out the same task twice.

import { DurableObject } from 'cloudflare:workers';
import type { CreateJobRequest, LeaseRequest, SubmitRequest } from '@pagewatt/spec';
import { Queue } from './queue.ts';

export class SiteQueue extends DurableObject<Record<string, unknown>> {
  private queue: Queue;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.queue = new Queue({ exec: (q, ...p) => sql.exec(q, ...p).toArray() as any[] });
  }

  createJob(req: CreateJobRequest) { return this.queue.createJob(req); }
  setJobState(id: string, state: 'active' | 'paused' | 'cancelled') { return this.queue.setJobState(id, state); }
  spec(id: string) { return this.queue.spec(id); }
  status(id: string) { return this.queue.status(id); }
  results(id: string, after: number, limit: number) { return this.queue.results(id, after, limit); }
  info() { return this.queue.info(); }
  lease(req: LeaseRequest) { return this.queue.lease(req); }
  submit(req: SubmitRequest) { return this.queue.submit(req); }
}
