import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/**
 * - `public`: públicas de todos; `all`: públicas + privadas em que participo;
 * - `hosted`: organizadas por mim; `joined`: em que sou convidado confirmado;
 * - `private`: privadas em que participo; `invites`: convites pendentes;
 * - `my_sessions`: organizadas ou confirmadas (contrato anterior).
 */
export const GAMEPLAY_SESSION_LIST_TYPES = [
  'public',
  'my_sessions',
  'invites',
  'all',
  'hosted',
  'joined',
  'private',
] as const;

export class QueryGameplaySessionDto {
  @IsOptional()
  @IsEnum(GAMEPLAY_SESSION_LIST_TYPES)
  type?: (typeof GAMEPLAY_SESSION_LIST_TYPES)[number];

  /** Próximas (agendadas e em andamento) ou passadas (concluídas e canceladas). */
  @IsOptional()
  @IsEnum(['upcoming', 'past'])
  when?: 'upcoming' | 'past';

  @IsOptional()
  @IsString()
  gameId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}
