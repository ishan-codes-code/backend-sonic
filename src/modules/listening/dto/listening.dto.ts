import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsUUID,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';

export enum PlaySource {
  SEARCH = 'search',
  PLAYLIST = 'playlist',
  RADIO = 'radio',
  QUEUE = 'queue',
  HISTORY = 'history',
}

export class RecordPlayDto {
  @IsUUID()
  @IsOptional()
  id?: string;

  @ValidateIf((dto: RecordPlayDto) => !dto.id)
  @IsUUID()
  songId?: string;

  @IsInt()
  @IsOptional()
  @Min(0)
  durationListenedSeconds?: number;

  @IsBoolean()
  @IsOptional()
  completed?: boolean;

  @IsEnum(PlaySource)
  @IsOptional()
  playSource?: PlaySource;
}

export class GetHistoryQueryDto {
  @IsInt()
  @IsOptional()
  @Min(1)
  @Max(50)
  @Type(() => Number)
  limit?: number = 20;

  @IsInt()
  @IsOptional()
  @Min(0)
  @Type(() => Number)
  offset?: number = 0;
}

export class ProgressSyncDto {
  @IsUUID()
  mediaId: string;

  @IsNumber()
  @Min(0)
  position: number;

  // Optional so a missing or non-positive duration reaches syncProgress,
  // which ignores the report, instead of failing validation.
  @IsNumber()
  @IsOptional()
  duration?: number;

  // Epoch milliseconds when the sample was taken on the device; optional
  // so a missing value can fall back to the server receive time.
  @IsNumber()
  @IsOptional()
  timestamp?: number;
}
