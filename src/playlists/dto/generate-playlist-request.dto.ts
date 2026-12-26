import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';
import { MAX_USER_PROMPT_LENGTH } from '@/agent';

export const MIN_PROMPT_LENGTH = 3;
export const MAX_PROMPT_LENGTH = MAX_USER_PROMPT_LENGTH;

export class GeneratePlaylistRequestDto {
  @ApiProperty({
    description: `Free-text mood, activity, or context prompt used to generate the playlist (${MIN_PROMPT_LENGTH}–${MAX_PROMPT_LENGTH} Unicode code points after trimming whitespace)`,
    example: '30 minutes of upbeat indie rock for a morning run, no explicit lyrics',
    minLength: MIN_PROMPT_LENGTH,
    maxLength: MAX_PROMPT_LENGTH,
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MinLength(MIN_PROMPT_LENGTH)
  @MaxLength(MAX_PROMPT_LENGTH)
  prompt!: string;
}
