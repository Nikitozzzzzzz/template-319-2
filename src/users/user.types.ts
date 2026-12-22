import { Field, Float, Int, ObjectType } from '@nestjs/graphql';

/**
 * GraphQL object types for the wallet API (code-first).
 *
 * `numberScalarMode: 'integer'` in the GraphQL module maps TS numbers to
 * Int by default, so every monetary field is explicitly declared as Float
 * and keeps its decimals in the schema.
 */

@ObjectType()
export class TransactionType {
  @Field(() => Int)
  id!: number;

  @Field(() => Float)
  amount!: number;

  @Field(() => String)
  createdAt!: Date;

  /** HELD | COMPLETED | FAILED */
  @Field(() => String)
  status!: string;

  @Field(() => Int, { nullable: true })
  accountFromId!: number | null;

  @Field(() => Int, { nullable: true })
  accountToId!: number | null;

  @Field(() => Int, { nullable: true })
  parentId!: number | null;
}

@ObjectType()
export class MonthlyStatsType {
  /** Calendar month in UTC, "YYYY-MM". */
  @Field(() => String)
  month!: string;

  @Field(() => Float)
  income!: number;

  @Field(() => Float)
  expense!: number;

  @Field(() => Int)
  count!: number;
}

@ObjectType()
export class AccountType {
  @Field(() => Int)
  id!: number;

  /** ISO 4217 code, e.g. USD. */
  @Field(() => String)
  currency!: string;

  /** Settled funds (COMPLETED movements only). */
  @Field(() => Float)
  balance!: number;

  /** Balance minus outstanding holds. */
  @Field(() => Float)
  available!: number;

  @Field(() => [TransactionType])
  transactions!: TransactionType[];

  @Field(() => [MonthlyStatsType])
  monthlyStats!: MonthlyStatsType[];
}

@ObjectType()
export class UserType {
  @Field(() => Int)
  id!: number;

  @Field(() => String)
  name!: string;

  @Field(() => [AccountType])
  accounts!: AccountType[];

  /** Per-currency user-level stats; months are prefixed with the currency. */
  @Field(() => [MonthlyStatsType])
  monthlyStats!: MonthlyStatsType[];
}

@ObjectType()
export class MutationResultType {
  @Field(() => Int)
  transactionId!: number;

  @Field(() => Int)
  accountId!: number;

  @Field(() => Float)
  balance!: number;

  @Field(() => Float)
  available!: number;
}

@ObjectType()
export class TransferResultType {
  @Field(() => MutationResultType)
  from!: MutationResultType;

  @Field(() => MutationResultType)
  to!: MutationResultType;
}
