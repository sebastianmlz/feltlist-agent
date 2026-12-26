import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  MAX_USER_PROMPT_LENGTH,
  type AssembledPlaylist,
  type ParsedConstraints,
  type PlaylistResponseMetrics,
} from '@/agent';
import type {
  CatalogAttribution,
  CatalogDeezerAttribution,
  CatalogItunesAttribution,
  ResolvedCatalogTrack,
} from '@/catalog';
import { ERROR_CODES, ErrorDetailDto, ErrorEnvelopeDto, type ErrorEnvelope } from '@/common';
import {
  GeneratePlaylistRequestDto,
  MAX_PROMPT_LENGTH,
  MIN_PROMPT_LENGTH,
} from './generate-playlist-request.dto';
import {
  GeneratePlaylistResponseDto,
  PlaylistTrackDto,
  type DeezerAttributionDto,
  type ItunesAttributionDto,
  type PlaylistAttributionDto,
  type PlaylistConstraintsAppliedDto,
  type PlaylistMetricsDto,
} from './generate-playlist-response.dto';

const SWAGGER_MODEL_PROPERTIES = 'swagger/apiModelProperties';

async function validateRequest(payload: Record<string, unknown>) {
  const dto = plainToInstance(GeneratePlaylistRequestDto, payload);
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, errors };
}

function getSwaggerPropertyMetadata(
  target: object,
  propertyKey: string,
): Record<string, unknown> | undefined {
  return Reflect.getMetadata(SWAGGER_MODEL_PROPERTIES, target, propertyKey) as
    Record<string, unknown> | undefined;
}

describe('GeneratePlaylistRequestDto', () => {
  it('CA-2: exports MIN_PROMPT_LENGTH = 3 and MAX_PROMPT_LENGTH synced with MAX_USER_PROMPT_LENGTH', () => {
    expect(MIN_PROMPT_LENGTH).toBe(3);
    expect(MAX_PROMPT_LENGTH).toBe(MAX_USER_PROMPT_LENGTH);
  });

  it('CA-2: trims surrounding whitespace from a valid prompt before validation', async () => {
    const { dto, errors } = await validateRequest({
      prompt: '  indie rock para correr  ',
    });

    expect(errors).toHaveLength(0);
    expect(dto.prompt).toBe('indie rock para correr');
  });

  it.each([
    { label: 'exact min length (3)', prompt: 'abc', expected: 'abc' },
    { label: 'exact min length after trim (3)', prompt: '  abc  ', expected: 'abc' },
    {
      label: 'exact max length (1000)',
      prompt: 'a'.repeat(MAX_USER_PROMPT_LENGTH),
      expected: 'a'.repeat(MAX_USER_PROMPT_LENGTH),
    },
    {
      label: 'exact max length after trim (1000)',
      prompt: `  ${'a'.repeat(MAX_USER_PROMPT_LENGTH)}  `,
      expected: 'a'.repeat(MAX_USER_PROMPT_LENGTH),
    },
  ])('CA-2: accepts prompt at boundary: $label', async ({ prompt, expected }) => {
    const { dto, errors } = await validateRequest({ prompt });

    expect(errors).toHaveLength(0);
    expect(dto.prompt).toBe(expected);
  });

  it.each([
    { label: 'length 2', prompt: 'ab' },
    { label: 'length 2 after trim', prompt: '   ab   ' },
    { label: 'length 1001', prompt: 'a'.repeat(MAX_USER_PROMPT_LENGTH + 1) },
  ])('CA-2: rejects prompt outside length bounds: $label', async ({ prompt }) => {
    const { errors } = await validateRequest({ prompt });

    expect(errors.some((error) => error.property === 'prompt')).toBe(true);
  });

  it.each([
    { label: 'missing prompt', payload: {} },
    { label: 'empty string', payload: { prompt: '' } },
    { label: 'spaces only', payload: { prompt: '   ' } },
    { label: 'tabs and newlines only', payload: { prompt: '\t\n  ' } },
  ])('CA-2: rejects invalid empty prompt: $label', async ({ payload }) => {
    const { errors } = await validateRequest(payload);

    expect(errors.some((error) => error.property === 'prompt')).toBe(true);
  });

  it.each([
    { label: 'number', value: 123 },
    { label: 'null', value: null },
    { label: 'boolean', value: true },
    { label: 'array', value: [] },
    { label: 'object', value: {} },
  ])('CA-2: rejects non-string prompt without throwing in transform: $label', async ({ value }) => {
    const { errors } = await validateRequest({ prompt: value });

    expect(errors).toHaveLength(1);
    expect(errors[0]?.property).toBe('prompt');
    expect(errors[0]?.constraints).toHaveProperty('isString');
  });

  it('CA-2: rejects unexpected extra properties when forbidNonWhitelisted is enabled', async () => {
    const { errors } = await validateRequest({
      prompt: 'lofi beats',
      extra: true,
    });

    const extraError = errors.find((error) => error.property === 'extra');
    expect(extraError).toBeDefined();
    expect(extraError?.constraints).toHaveProperty('whitelistValidation');
  });
});

describe('Playlist and error DTO metadata and type contracts', () => {
  it('CA-3: declares type String and nullable true for nullable fields in PlaylistTrackDto', () => {
    for (const field of ['isrc', 'coverUrl', 'previewUrl'] as const) {
      const metadata = getSwaggerPropertyMetadata(PlaylistTrackDto.prototype, field);
      expect(metadata, `${field} should have @ApiProperty metadata`).toBeDefined();
      expect(metadata?.type).toBe(String);
      expect(metadata?.nullable).toBe(true);
    }
  });

  it('CA-3: declares Swagger metadata on ErrorDetailDto, ErrorEnvelopeDto, and GeneratePlaylistResponseDto', () => {
    const codeMetadata = getSwaggerPropertyMetadata(ErrorDetailDto.prototype, 'code');
    expect(codeMetadata?.enum).toEqual([...ERROR_CODES]);
    expect(getSwaggerPropertyMetadata(ErrorDetailDto.prototype, 'message')).toBeDefined();
    expect(getSwaggerPropertyMetadata(ErrorDetailDto.prototype, 'requestId')).toBeDefined();
    expect(getSwaggerPropertyMetadata(ErrorDetailDto.prototype, 'details')?.required).toBe(false);
    expect(getSwaggerPropertyMetadata(ErrorEnvelopeDto.prototype, 'error')).toBeDefined();

    for (const field of [
      'title',
      'moodSummary',
      'coverCollageUrls',
      'totalDurationSec',
      'trackCount',
      'constraintsApplied',
      'attribution',
      'metrics',
      'tracks',
    ] as const) {
      expect(
        getSwaggerPropertyMetadata(GeneratePlaylistResponseDto.prototype, field),
        `${field} should have @ApiProperty metadata`,
      ).toBeDefined();
    }
  });

  it('CA-4: keeps response and error DTOs structurally compatible with domain types', () => {
    expectTypeOf<PlaylistTrackDto>().toExtend<ResolvedCatalogTrack>();
    expectTypeOf<PlaylistConstraintsAppliedDto>().toExtend<ParsedConstraints>();
    expectTypeOf<DeezerAttributionDto>().toExtend<CatalogDeezerAttribution>();
    expectTypeOf<ItunesAttributionDto>().toExtend<CatalogItunesAttribution>();
    expectTypeOf<PlaylistAttributionDto>().toExtend<CatalogAttribution>();
    expectTypeOf<PlaylistMetricsDto>().toExtend<PlaylistResponseMetrics>();
    expectTypeOf<GeneratePlaylistResponseDto>().toExtend<AssembledPlaylist>();
    expectTypeOf<ErrorDetailDto>().toExtend<ErrorEnvelope['error']>();
    expectTypeOf<ErrorEnvelopeDto>().toExtend<ErrorEnvelope>();
  });
});
