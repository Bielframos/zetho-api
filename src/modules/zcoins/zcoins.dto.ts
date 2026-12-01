import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class ZCoinStatementQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;

  /** Id do último lançamento já exibido. */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/, { message: 'cursor inválido' })
  cursor?: string;
}

export class ZCoinInputDto {
  @IsString()
  @MaxLength(64)
  reason!: string;

  /** Item que gerou a recompensa (lista, item de lista ou comentário). */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/, {
    message: 'targetId inválido',
  })
  targetId?: string | null;
}

export class ZCoinOutputDto {
  @IsString()
  @MaxLength(64)
  reason!: string;
}
