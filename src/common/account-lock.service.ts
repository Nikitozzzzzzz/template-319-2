import { ConflictException, Injectable } from '@nestjs/common';

/**
 * Per-account serialisation of mutations inside this process.
 *
 * Each account id owns a promise chain: a mutation appends its critical
 * section to the chain and waits for it, so two concurrent withdrawals or
 * transfers touching the same account can never read the same stale
 * balance and both pass the funds check.
 *
 * A transfer locks both accounts by taking their chains in ascending
 * account-id order, which makes lock ordering global and rules out
 * deadlocks between two opposite-direction transfers.
 */
@Injectable()
export class AccountLockService {
  private readonly chains = new Map<number, Promise<void>>();

  /** Run `task` with exclusive access to `accountId`. */
  async runExclusive<T>(accountId: number, task: () => Promise<T>): Promise<T> {
    return this.runManyExclusive([accountId], task);
  }

  /**
   * Run `task` while holding the locks of all given accounts. Duplicate
   * ids are collapsed; locks are acquired in ascending id order.
   */
  async runManyExclusive<T>(
    accountIds: number[],
    task: () => Promise<T>,
  ): Promise<T> {
    const ordered = [...new Set(accountIds)].sort((a, b) => a - b);
    if (ordered.length === 0) {
      throw new ConflictException('No account to lock');
    }

    const releaseAll = await this.acquireAll(ordered);
    try {
      return await task();
    } finally {
      releaseAll();
    }
  }

  private async acquireAll(ids: number[]): Promise<() => void> {
    const releases: Array<() => void> = [];
    for (const id of ids) {
      try {
        releases.push(await this.acquire(id));
      } catch (err) {
        // Never leave half of the locks held.
        for (const release of releases.reverse()) {
          release();
        }
        throw err;
      }
    }
    return () => {
      for (const release of releases) {
        release();
      }
    };
  }

  private acquire(accountId: number): Promise<() => void> {
    const previous = this.chains.get(accountId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The tail of the chain is always a settled-safe promise; if the
    // queued task rejected, the chain must still continue.
    const tail = previous.catch(() => undefined).then(() => current);
    this.chains.set(accountId, tail);
    return previous
      .catch(() => undefined)
      .then(() => () => {
        release();
        if (this.chains.get(accountId) === tail) {
          this.chains.delete(accountId);
        }
      });
  }
}
