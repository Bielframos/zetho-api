import { Type } from 'class-transformer';
import { IsBoolean, IsOptional, ValidateNested } from 'class-validator';

class SocialPreferencesInput {
  @IsOptional() @IsBoolean() inApp?: boolean;
  @IsOptional() @IsBoolean() email?: boolean;
  @IsOptional() @IsBoolean() push?: boolean;
}

class SessionsPreferencesInput {
  @IsOptional() @IsBoolean() inApp?: boolean;
  @IsOptional() @IsBoolean() email?: boolean;
  @IsOptional() @IsBoolean() push?: boolean;
}

class ReleasesPreferencesInput {
  @IsOptional() @IsBoolean() inApp?: boolean;
  @IsOptional() @IsBoolean() push?: boolean;
}

class NewsPreferencesInput {
  @IsOptional() @IsBoolean() email?: boolean;
}

/** Alteração parcial: só os canais enviados mudam. */
export class UpdateNotificationPreferencesDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => SocialPreferencesInput)
  social?: SocialPreferencesInput;

  @IsOptional()
  @ValidateNested()
  @Type(() => SessionsPreferencesInput)
  sessions?: SessionsPreferencesInput;

  @IsOptional()
  @ValidateNested()
  @Type(() => ReleasesPreferencesInput)
  releases?: ReleasesPreferencesInput;

  @IsOptional()
  @ValidateNested()
  @Type(() => NewsPreferencesInput)
  news?: NewsPreferencesInput;
}
