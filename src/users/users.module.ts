import { Module } from '@nestjs/common';
import { AccountLockService } from '../common/account-lock.service.js';
import { LedgerService } from './ledger.service.js';
import { UserResolver } from './user.resolver.js';
import { UserService } from './user.service.js';

@Module({
  providers: [UserResolver, UserService, LedgerService, AccountLockService],
})
export class UsersModule {}
