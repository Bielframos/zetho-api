import { Type } from 'class-transformer';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

class PushKeysInput {
  @IsString()
  @Matches(BASE64URL)
  @MaxLength(255)
  p256dh!: string;

  @IsString()
  @Matches(BASE64URL)
  @MaxLength(64)
  auth!: string;
}

/** Mesmo formato de `PushSubscription.toJSON()` no navegador. */
export class PushSubscriptionInput {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  endpoint!: string;

  @ValidateNested()
  @Type(() => PushKeysInput)
  keys!: PushKeysInput;

  /** Enviado pelo navegador; ignorado (a expiração chega como 404/410). */
  @IsOptional()
  @IsNumber()
  expirationTime?: number | null;
}

export class PushUnsubscribeInput {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  endpoint!: string;
}
