import { PostsStatus } from 'src/infra/appwrite/appwrite.enums';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class GeneratePostDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  suggestion?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(720)
  captureWindowHours?: number;
}

export class GenerateGuidedPostDto {
  @IsUrl({ require_protocol: true, protocols: ['http', 'https'] })
  url!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  instructions?: string;
}

export class GetEditorNewsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(720)
  captureWindowHours?: number;
}

export class CreatePostDto {
  @IsString()
  @MaxLength(255)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  subtitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  slug?: string;

  @IsString()
  @MaxLength(8000)
  body!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  mainImage?: string;

  @IsOptional()
  @IsEnum(PostsStatus)
  status?: PostsStatus;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  relatedGameIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  seo?: string;

  @IsOptional()
  @IsUrl()
  originalSourceUrl?: string;

  @IsString()
  authorId!: string;
}

export class SearchPostsDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;

  @IsOptional()
  @IsEnum(PostsStatus)
  status?: PostsStatus;

  @IsOptional()
  @IsString()
  authorId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(48)
  tag?: string;

  @IsOptional()
  @IsString()
  gameId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}

export class PopularTagsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class SitemapPostsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5000)
  pageSize?: number;
}

export class PublicNewsDto {
  @IsOptional()
  @IsString()
  @MaxLength(96)
  gameId?: string;

  /** Tag exata, como aparece na notícia (`posts.tags`, até 48 caracteres). */
  @IsOptional()
  @IsString()
  @MaxLength(48)
  tag?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  pageSize?: number;
}
