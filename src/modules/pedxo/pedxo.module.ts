import { Module } from '@nestjs/common';
import { PedxoService } from './pedxo.service';

@Module({
  providers: [PedxoService],
  exports: [PedxoService],
})
export class PedxoModule {}
