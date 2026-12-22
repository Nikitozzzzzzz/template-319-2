import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { TransactionStatus } from '../generated/prisma/enums.js';
import { AccountLockService } from '../common/account-lock.service.js';
import { parseAmount, roundMoney, sumMoney } from '../common/money.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Returned by every mutation: the movement plus the fresh account state. */
export interface MutationResult {
  transactionId: number;
  accountId: number;
  balance: number;
  available: number;
}

interface LoadedAccount {
  id: number;
  userId: number;
  currency: string;
}

interface TxLite {
  id: number;
  accountFromId: number | null;
  accountToId: number | null;
  amount: number;
  status: TransactionStatus;
  parentId: number | null;
}

const TX_LITE_SELECT = {
  id: true,
  accountFromId: true,
  accountToId: true,
  amount: true,
  status: true,
  parentId: true,
} as const;

/**
 * deposit / withdraw / transfer.
 *
 * Concurrency model (see DECISIONS.md): each mutation runs inside the
 * in-process per-account lock of `AccountLockService`, re-reads the funds
 * straight from the database (the read cache is never used on this path)
 * and writes the movement row. As defence in depth against a second
 * replica, the funds check and the insert additionally run together in a
 * SERIALIZABLE Postgres transaction with bounded retries, so two
 * concurrent withdrawals can never overdraft an account even if they are
 * processed by different processes.
 */
@Injectable()
export class LedgerService {
  private static readonly MAX_ATTEMPTS = 3;

  constructor(
    private readonly prisma: PrismaService,
    private readonly locks: AccountLockService,
  ) {}

  /** Credit an account (пополнение). */
  async deposit(
    amount: number,
    accountId?: number,
    user?: string,
    currency?: string,
  ): Promise<MutationResult> {
    const value = this.validateAmount(amount);
    const account = await this.resolveAccount(accountId, user, currency);
    return this.locks.runExclusive(account.id, () =>
      this.mutate(account.id, { toId: account.id, amount: value }),
    );
  }

  /** Debit an account (списание), refusing to overdraft. */
  async withdraw(
    amount: number,
    accountId?: number,
    user?: string,
    currency?: string,
  ): Promise<MutationResult> {
    const value = this.validateAmount(amount);
    const account = await this.resolveAccount(accountId, user, currency);
    return this.locks.runExclusive(account.id, () =>
      this.mutate(account.id, { fromId: account.id, amount: value }),
    );
  }

  /** Move money between two same-currency accounts (перевод). */
  async transfer(
    amount: number,
    fromAccountId: number,
    toAccountId: number,
  ): Promise<{ from: MutationResult; to: MutationResult }> {
    const value = this.validateAmount(amount);
    if (fromAccountId === toAccountId) {
      throw new BadRequestException('Cannot transfer to the same account');
    }
    const [from, to] = [
      await this.loadAccount(fromAccountId),
      await this.loadAccount(toAccountId),
    ];
    if (from.currency !== to.currency) {
      throw new BadRequestException(
        `Cross-currency transfers are not supported (${from.currency} -> ${to.currency})`,
      );
    }

    // Lock both accounts in a globally consistent (ascending) order.
    return this.locks.runManyExclusive([from.id, to.id], async () => {
      const tx = await this.mutate(from.id, {
        fromId: from.id,
        toId: to.id,
        amount: value,
      });
      return {
        from: tx,
        to: await this.result(tx.transactionId, to.id),
      };
    });
  }

  /**
   * One movement row, funds-checked and inserted atomically. `target` is
   * the account whose balance must cover the debit (for a deposit there is
   * no debit side, so nothing to check beyond sanity).
   */
  private async mutate(
    targetId: number,
    movement: { fromId?: number; toId?: number; amount: number },
  ): Promise<MutationResult> {
    const debitId = movement.fromId ?? null;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const created = await this.prisma.$transaction(
          async (tx) => {
            if (debitId !== null) {
              const balance = await this.balanceInside(tx, debitId);
              if (balance < movement.amount) {
                throw new ConflictException(
                  `Insufficient funds on account ${debitId}: balance ${balance}, requested ${movement.amount}`,
                );
              }
            }
            return tx.transaction.create({
              data: {
                accountFromId: movement.fromId ?? null,
                accountToId: movement.toId ?? null,
                amount: movement.amount,
                status: TransactionStatus.COMPLETED,
                createdAt: new Date(),
              },
              select: TX_LITE_SELECT,
            });
          },
          { isolationLevel: 'Serializable' },
        );
        void targetId;
        return this.result(created.id, debitId ?? targetId);
      } catch (err) {
        const code = (err as { code?: string }).code;
        // 40001 serialization_failure / 40P01 deadlock_detected: retry the
        // whole unit of work, but only a bounded number of times.
        if (
          (code === '40001' || code === '40P01') &&
          attempt < LedgerService.MAX_ATTEMPTS
        ) {
          continue;
        }
        throw err;
      }
    }
  }

  /** Settled balance computed in SQL inside the serializable transaction. */
  private async balanceInside(
    tx: {
      $queryRawUnsafe: (q: string, ...p: unknown[]) => Promise<Array<Record<string, unknown>>>;
    },
    accountId: number,
  ): Promise<number> {
    const rows = await tx.$queryRawUnsafe(
      `SELECT COALESCE(SUM(CASE WHEN "account_to" = $1 THEN "amount" ELSE 0 END), 0) -
              COALESCE(SUM(CASE WHEN "account_from" = $1 THEN "amount" ELSE 0 END), 0) AS balance
         FROM "transactions"
        WHERE "status" = 'COMPLETED'::"transaction_status"
          AND ("account_from" = $1 OR "account_to" = $1)`,
      accountId,
    );
    return roundMoney(Number(rows[0]?.balance ?? 0));
  }

  private validateAmount(raw: number): number {
    const value = parseAmount(raw);
    if (value === null) {
      throw new BadRequestException(
        'amount must be a positive number with at most two decimals',
      );
    }
    return value;
  }

  private async resolveAccount(
    accountId: number | undefined,
    user: string | undefined,
    currency: string | undefined,
  ): Promise<LoadedAccount> {
    if (accountId !== undefined) {
      return this.loadAccount(accountId);
    }
    if (user === undefined || currency === undefined) {
      throw new BadRequestException(
        'Provide either accountId, or both user and currency',
      );
    }
    const found = await this.prisma.account.findFirst({
      where: { currency, user: { name: user } },
      orderBy: { id: 'asc' },
    });
    if (!found) {
      throw new NotFoundException(`No ${currency} account for user "${user}"`);
    }
    return { id: found.id, userId: found.userId, currency: found.currency };
  }

  private async loadAccount(accountId: number): Promise<LoadedAccount> {
    const found = await this.prisma.account.findUnique({
      where: { id: accountId },
    });
    if (!found) {
      throw new NotFoundException(`Account ${accountId} not found`);
    }
    return {
      id: found.id,
      userId: found.userId,
      currency: found.currency,
    };
  }

  /** Fresh post-mutation state of one account. */
  private async result(
    transactionId: number,
    accountId: number,
  ): Promise<MutationResult> {
    const rows = (await this.prisma.transaction.findMany({
      where: {
        OR: [{ accountFromId: accountId }, { accountToId: accountId }],
      },
      select: TX_LITE_SELECT,
    })) as TxLite[];
    return {
      transactionId,
      accountId,
      balance: this.signedTotal(rows, false),
      available: this.signedTotal(rows, true),
    };
  }

  private signedTotal(rows: TxLite[], includeHolds: boolean): number {
    const inflow: number[] = [];
    const outflow: number[] = [];
    for (const row of rows) {
      if (row.status === TransactionStatus.FAILED) continue;
      if (row.status === TransactionStatus.HELD && !includeHolds) continue;
      if (row.accountToId !== null) inflow.push(row.amount);
      if (row.accountFromId !== null) outflow.push(row.amount);
    }
    return roundMoney(sumMoney(inflow) - sumMoney(outflow));
  }
}
