import { Args, Mutation, Query, Resolver } from '@nestjs/graphql';
import { LedgerService } from './ledger.service.js';
import { UserService } from './user.service.js';
import {
  MutationResultType,
  TransferResultType,
  UserType,
} from './user.types.js';

@Resolver()
export class UserResolver {
  constructor(
    private readonly users: UserService,
    private readonly ledger: LedgerService,
  ) {}

  /**
   * Full wallet aggregate for an exact user name. Optional `from`/`to`
   * ("YYYY-MM", inclusive) bound the monthly stats window.
   */
  @Query(() => UserType, {
    description: 'Wallet aggregate: accounts, balances and monthly stats',
  })
  async user(
    @Args('name') name: string,
    @Args('from', { type: () => String, nullable: true }) from?: string,
    @Args('to', { type: () => String, nullable: true }) to?: string,
  ): Promise<UserType> {
    return this.users.getUser(name, from, to);
  }

  /** Credit an account (пополнение счёта). */
  @Mutation(() => MutationResultType, {
    description: 'Deposit money into an account',
  })
  async deposit(
    @Args('amount', { type: () => Number }) amount: number,
    @Args('accountId', { type: () => Number, nullable: true })
    accountId?: number,
    @Args('user', { type: () => String, nullable: true }) user?: string,
    @Args('currency', { type: () => String, nullable: true })
    currency?: string,
  ): Promise<MutationResultType> {
    return this.ledger.deposit(amount, accountId, user, currency);
  }

  /** Debit an account (списание средств). */
  @Mutation(() => MutationResultType, {
    description: 'Withdraw money from an account',
  })
  async withdraw(
    @Args('amount', { type: () => Number }) amount: number,
    @Args('accountId', { type: () => Number, nullable: true })
    accountId?: number,
    @Args('user', { type: () => String, nullable: true }) user?: string,
    @Args('currency', { type: () => String, nullable: true })
    currency?: string,
  ): Promise<MutationResultType> {
    return this.ledger.withdraw(amount, accountId, user, currency);
  }

  /** Move money between two same-currency accounts (перевод средств). */
  @Mutation(() => TransferResultType, {
    description: 'Transfer money between two accounts of the same currency',
  })
  async transfer(
    @Args('amount', { type: () => Number }) amount: number,
    @Args('fromAccountId', { type: () => Number }) fromAccountId: number,
    @Args('toAccountId', { type: () => Number }) toAccountId: number,
  ): Promise<TransferResultType> {
    return this.ledger.transfer(amount, fromAccountId, toAccountId);
  }
}
