import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { TransactionStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { roundMoney, sumMoney } from '../common/money.js';

/** The subset of a transaction row that the money rules look at. */
export interface TxRow {
  id: number;
  accountFromId: number | null;
  accountToId: number | null;
  amount: number;
  status: TransactionStatus;
  parentId: number | null;
  createdAt: Date;
}

export interface AccountStats {
  month: string;
  income: number;
  expense: number;
  count: number;
}

/** Shape returned by the service == shape exposed by the GraphQL schema. */
export interface AccountView {
  id: number;
  currency: string;
  balance: number;
  available: number;
  transactions: Array<Omit<TxRow, 'createdAt'> & { createdAt: string }>;
  monthlyStats: AccountStats[];
}

export interface UserView {
  id: number;
  name: string;
  accounts: AccountView[];
  monthlyStats: AccountStats[];
}

const MONTH_RE = /^(\d{4})-(\d{2})$/;

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** True if `month` ("YYYY-MM") is within [from, to] inclusive. */
function monthInRange(month: string, from?: string, to?: string): boolean {
  if (from && month < from) return false;
  if (to && month > to) return false;
  return true;
}

/**
 * Wallet domain rules and the read path for the `user` query.
 *
 * Money rules (see DECISIONS.md):
 *  - A transaction row is a movement of `amount` from `accountFromId` to
 *    `accountToId`; a null side means cash in / cash out of the system.
 *  - FAILED rows never move money. HELD rows are real reservations: they
 *    reduce `available` but not `balance`. COMPLETED rows move money for
 *    both.
 *  - `parent_id` links corrections (refunds, partial captures, reversals)
 *    to the original transaction. Corrections always move money, but they
 *    do not count as their own activity in monthly stats: a refund must
 *    not inflate the transaction count or appear as new income.
 *  - Transfers between two accounts of the same user are internal moves:
 *    they change per-account balances but are neither income nor expense
 *    for the user as a whole.
 *  - Months are cut in UTC; optional `from`/`to` ("YYYY-MM") bound the
 *    window. Stats never mix currencies: each account reports its own,
 *    and the user-level stats are reported per currency.
 */
@Injectable()
export class UserService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Load the whole user aggregate in one Prisma call and compute derived
   * data in TypeScript (per the nestjs-graphql skill: no @ResolveField,
   * no DataLoader on this path).
   */
  async getUser(name: string, monthsFrom?: string, monthsTo?: string): Promise<UserView> {
    const from = this.validateMonth(monthsFrom, 'from');
    const to = this.validateMonth(monthsTo, 'to');
    if (from && to && from > to) {
      throw new BadRequestException('"from" month must not be after "to"');
    }

    const user = await this.prisma.user.findFirst({
      where: { name: { equals: name } },
      include: {
        accounts: {
          orderBy: { id: 'asc' },
          include: {
            outgoing: true,
            incoming: true,
          },
        },
      },
    });
    if (!user) {
      throw new NotFoundException(`User "${name}" not found`);
    }

    const loaded = user.accounts.map((account) => {
      const byId = new Map<number, TxRow>();
      for (const tx of [...account.outgoing, ...account.incoming]) {
        byId.set(tx.id, {
          id: tx.id,
          accountFromId: tx.accountFromId,
          accountToId: tx.accountToId,
          amount: tx.amount,
          status: tx.status,
          parentId: tx.parentId,
          createdAt: tx.createdAt,
        });
      }
      const transactions = [...byId.values()].sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id,
      );
      return {
        id: account.id,
        currency: account.currency,
        balance: this.balanceOf(transactions),
        available: this.availableOf(transactions),
        transactions,
        monthlyStats: this.monthlyStatsOf(transactions, from, to),
      };
    });

    // User-level stats: one series per currency, so EUR and USD cents are
    // never added together.
    const accountIds = new Set(loaded.map((a) => a.id));
    const statsByCurrency = new Map<string, Map<string, AccountStats>>();
    for (const account of loaded) {
      const series = this.monthlyStatsOf(
        account.transactions,
        from,
        to,
        accountIds,
      );
      const target = statsByCurrency.get(account.currency) ?? new Map();
      for (const stat of series) {
        const prev = target.get(stat.month);
        if (prev) {
          prev.income = roundMoney(prev.income + stat.income);
          prev.expense = roundMoney(prev.expense + stat.expense);
          prev.count += stat.count;
        } else {
          target.set(stat.month, { ...stat });
        }
      }
      statsByCurrency.set(account.currency, target);
    }
    const monthlyStats = [...statsByCurrency.entries()]
      .flatMap(([currency, series]) =>
        [...series.values()].map((s) => ({
          ...s,
          month: `${currency} ${s.month}`,
        })),
      )
      .sort((a, b) => a.month.localeCompare(b.month));

    const accounts: AccountView[] = loaded.map((account) => ({
      ...account,
      transactions: account.transactions.map((tx) => ({
        ...tx,
        createdAt: tx.createdAt.toISOString(),
      })),
    }));

    return { id: user.id, name: user.name, accounts, monthlyStats };
  }

  private validateMonth(value: string | undefined, field: string): string | undefined {
    if (value === undefined) return undefined;
    if (!MONTH_RE.test(value)) {
      throw new BadRequestException(`"${field}" must look like YYYY-MM`);
    }
    const monthNum = Number(value.slice(5, 7));
    if (monthNum < 1 || monthNum > 12) {
      throw new BadRequestException(`"${field}" month must be 01..12`);
    }
    return value;
  }

  /** Completed movements only: what the account actually owns. */
  balanceOf(transactions: TxRow[]): number {
    return this.signedSum(transactions, (tx) => tx.status === TransactionStatus.COMPLETED);
  }

  /** Balance minus outstanding holds. */
  availableOf(transactions: TxRow[]): number {
    return this.signedSum(
      transactions,
      (tx) =>
        tx.status === TransactionStatus.COMPLETED ||
        tx.status === TransactionStatus.HELD,
    );
  }

  private signedSum(
    transactions: TxRow[],
    counts: (tx: TxRow) => boolean,
  ): number {
    // Corrections (parent_id set) are already signed in the ledger, so no
    // special-casing is needed here; FAILED rows never count.
    const inflow: number[] = [];
    const outflow: number[] = [];
    for (const tx of transactions) {
      if (!counts(tx)) continue;
      if (tx.accountToId !== null) inflow.push(tx.amount);
      if (tx.accountFromId !== null) outflow.push(tx.amount);
    }
    return roundMoney(sumMoney(inflow) - sumMoney(outflow));
  }

  /**
   * Monthly income/expense/count for one account.
   *
   * `externalOwnerIds` marks the accounts owned by the same user: a
   * movement with both sides external-owned is an own-account transfer
   * and is skipped entirely (income == expense would only add noise).
   */
  monthlyStatsOf(
    transactions: TxRow[],
    from?: string,
    to?: string,
    externalOwnerIds?: Set<number>,
  ): AccountStats[] {
    const byMonth = new Map<string, AccountStats>();
    for (const tx of transactions) {
      if (tx.status === TransactionStatus.FAILED) continue;
      if (tx.parentId !== null) continue; // correction of another txn
      if (
        externalOwnerIds &&
        tx.accountFromId !== null &&
        tx.accountToId !== null &&
        externalOwnerIds.has(tx.accountFromId) &&
        externalOwnerIds.has(tx.accountToId)
      ) {
        continue; // internal transfer
      }
      const month = monthKey(tx.createdAt);
      if (!monthInRange(month, from, to)) continue;

      let stat = byMonth.get(month);
      if (!stat) {
        stat = { month, income: 0, expense: 0, count: 0 };
        byMonth.set(month, stat);
      }
      if (tx.accountToId !== null) stat.income = roundMoney(stat.income + tx.amount);
      if (tx.accountFromId !== null) stat.expense = roundMoney(stat.expense + tx.amount);
      stat.count += 1;
    }
    return [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
  }
}
