import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Controller, Get, HttpStatus, Inject, Optional } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AppShutdownService, DomainException, ErrorEnvelopeDto } from '@/common';
import { HealthResponseDto, ReadinessResponseDto } from './health.dto';

function readPackageVersion(): string {
  try {
    const raw = readFileSync(resolve(process.cwd(), 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

@ApiTags('health')
@SkipThrottle()
@Controller('health')
export class HealthController {
  private readonly version = readPackageVersion();

  constructor(
    @Optional() @Inject(AppShutdownService) private readonly shutdown?: AppShutdownService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Service health and version check' })
  @ApiOkResponse({ type: HealthResponseDto })
  getHealth(): HealthResponseDto {
    return {
      status: 'ok',
      version: this.version,
      uptimeSec: Math.floor(process.uptime()),
    };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Service readiness probe for accepting traffic' })
  @ApiOkResponse({ type: ReadinessResponseDto })
  @ApiServiceUnavailableResponse({
    type: ErrorEnvelopeDto,
    description: 'Service is shutting down and not accepting new traffic',
  })
  getReadiness(): ReadinessResponseDto {
    if (this.shutdown?.isShuttingDown) {
      throw new DomainException(
        'SERVICE_UNAVAILABLE',
        'Service is shutting down',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    return {
      status: 'ready',
      version: this.version,
      uptimeSec: Math.floor(process.uptime()),
    };
  }
}
