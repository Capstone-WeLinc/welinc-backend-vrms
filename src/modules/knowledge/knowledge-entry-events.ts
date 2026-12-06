import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

type Listener = (
  entryId: string,
  tx: Prisma.TransactionClient,
) => Promise<void>;

/**
 * A guide's publish, new version or status move, told to whoever listens (spec 0042 plugs in the
 * AI trigger that re-suggests on open tickets built on it). KnowledgeModule cannot import the AI
 * module, so the AI module registers here at startup, as it does for the meaning search.
 */
@Injectable()
export class KnowledgeEntryEvents {
  private listeners: Listener[] = [];

  onChanged(listener: Listener): void {
    this.listeners.push(listener);
  }

  /** Called inside the change's own transaction, so the job rows commit or roll back with it. */
  async changed(entryId: string, tx: Prisma.TransactionClient): Promise<void> {
    for (const l of this.listeners) await l(entryId, tx);
  }
}
