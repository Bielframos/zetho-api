import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class RatingsFeedQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  pageSize = 12;
}

export const PROFILE_RATINGS_SORTS = ['recent', 'top'] as const;
export type ProfileRatingsSort = (typeof PROFILE_RATINGS_SORTS)[number];

export class ProfileRatingsQueryDto extends RatingsFeedQueryDto {
  @IsOptional()
  @IsIn(PROFILE_RATINGS_SORTS)
  sort: ProfileRatingsSort = 'recent';
}

export class VoteRatingDto {
  @IsNotEmpty()
  @IsEnum(['up', 'down'])
  operation: 'up' | 'down';
}

export class CreateRatingDto {
  @IsNotEmpty()
  @IsNumber()
  @Min(0.5)
  @Max(5)
  rating: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8000)
  content?: string;

  /** Ausente: mantém a marcação atual da review (ou `false` em review nova). */
  @IsOptional()
  @IsBoolean()
  containsSpoilers?: boolean;
}
