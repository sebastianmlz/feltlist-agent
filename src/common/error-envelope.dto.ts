import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ERROR_CODES, type ErrorCode, type ErrorEnvelope } from './errors';

export class ErrorDetailDto {
  @ApiProperty({ enum: ERROR_CODES, example: 'VALIDATION_ERROR' })
  code!: ErrorCode;

  @ApiProperty({ example: 'Validation failed' })
  message!: string;

  @ApiProperty({ example: '8b2c4e2a-5f2b-4d7c-9c2a-1e8b3c4d5e6f' })
  requestId!: string;

  @ApiPropertyOptional({
    description:
      'Optional structured error details (e.g., validation error list or domain diagnostic metadata)',
    oneOf: [
      { type: 'object', additionalProperties: true },
      { type: 'array', items: { type: 'string' } },
    ],
  })
  details?: unknown;
}

export class ErrorEnvelopeDto implements ErrorEnvelope {
  @ApiProperty({ type: () => ErrorDetailDto })
  error!: ErrorDetailDto;
}
