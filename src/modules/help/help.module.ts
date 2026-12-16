import { Module } from '@nestjs/common';
import SharedModule from '../../shared/shared.module';
import { HelpController } from './help.controller';
import { HelpService } from './help.service';

// Spec 0054: first time help
@Module({
  imports: [SharedModule],
  controllers: [HelpController],
  providers: [HelpService],
})
export class HelpModule {}
