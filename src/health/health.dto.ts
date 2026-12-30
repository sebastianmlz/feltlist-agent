import { ApiProperty } from '@nestjs/swagger';

export class HealthResponseDto {
  @ApiProperty({ example: 'ok', enum: ['ok'] })
  status!: 'ok';

  @ApiProperty({ example: '1.0.0' })
  version!: string;

  @ApiProperty({ example: 42, description: 'Process uptime in whole seconds' })
  uptimeSec!: number;
}

export class ReadinessResponseDto {
  @ApiProperty({ example: 'ready', enum: ['ready'] })
  status!: 'ready';

  @ApiProperty({ example: '1.0.0' })
  version!: string;

  @ApiProperty({ example: 42, description: 'Process uptime in whole seconds' })
  uptimeSec!: number;
}
