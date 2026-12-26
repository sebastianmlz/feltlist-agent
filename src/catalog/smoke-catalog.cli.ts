import 'reflect-metadata';
import type { AppConfigService } from '@/config';
import { CatalogService } from './catalog.service';
import type { CatalogResolutionResult, CatalogTrackProposal } from './catalog.types';
import { DeezerClient } from './deezer.client';
import type { DeezerSearchOptions, DeezerSearchQuery, DeezerTrack } from './deezer.types';
import { ItunesClient } from './itunes.client';

interface SmokeTrackCase extends CatalogTrackProposal {
  category: 'studio' | 'collab' | 'spanish' | 'live' | 'remix';
  mustResolve: boolean;
  itunesPass?: boolean;
}

export const SMOKE_CATALOG_CASES: readonly SmokeTrackCase[] = [
  // Studio
  {
    artist: 'Daft Punk',
    title: 'Get Lucky',
    category: 'studio',
    mustResolve: true,
    itunesPass: true,
  },
  {
    artist: 'Phoenix',
    title: 'Lisztomania',
    category: 'studio',
    mustResolve: true,
    itunesPass: true,
  },
  {
    artist: 'Radiohead',
    title: 'No Surprises',
    category: 'studio',
    mustResolve: true,
    itunesPass: true,
  },
  {
    artist: 'The Beatles',
    title: 'Hey Jude',
    category: 'studio',
    mustResolve: true,
    itunesPass: true,
  },
  {
    artist: 'Tame Impala',
    title: 'The Less I Know The Better',
    category: 'studio',
    mustResolve: true,
  },
  { artist: 'Taylor Swift', title: 'Long Live', category: 'studio', mustResolve: true },
  {
    artist: 'Adele',
    title: 'Someone Like You',
    category: 'studio',
    mustResolve: true,
    itunesPass: true,
  },
  { artist: 'Coldplay', title: 'Yellow', category: 'studio', mustResolve: true, itunesPass: true },

  // Collaborations
  {
    artist: 'Queen & David Bowie',
    title: 'Under Pressure',
    category: 'collab',
    mustResolve: true,
    itunesPass: true,
  },
  { artist: 'Bob Marley', title: 'Three Little Birds', category: 'collab', mustResolve: true },
  { artist: 'Kendrick Lamar & SZA', title: 'All The Stars', category: 'collab', mustResolve: true },
  { artist: 'Florence', title: 'Dog Days Are Over', category: 'collab', mustResolve: true },
  { artist: 'Bad Bunny x Jhayco', title: 'Dákiti', category: 'collab', mustResolve: true },

  // Spanish titles
  {
    artist: 'Soda Stereo',
    title: 'De Música Ligera',
    category: 'spanish',
    mustResolve: true,
    itunesPass: true,
  },
  {
    artist: 'Gustavo Cerati',
    title: 'Crimen',
    category: 'spanish',
    mustResolve: true,
    itunesPass: true,
  },
  { artist: 'Andrés Calamaro', title: 'Flaca', category: 'spanish', mustResolve: true },
  { artist: 'Shakira', title: 'Ojos Así', category: 'spanish', mustResolve: true },
  {
    artist: 'Héroes del Silencio',
    title: 'Entre dos tierras',
    category: 'spanish',
    mustResolve: true,
  },

  // Live / Unplugged
  {
    artist: 'Soda Stereo',
    title: 'En la Ciudad de la Furia (MTV Unplugged)',
    category: 'live',
    mustResolve: true,
  },
  { artist: 'Nirvana', title: 'About a Girl (Unplugged)', category: 'live', mustResolve: true },
  { artist: 'Gustavo Cerati', title: 'Crimen (En Vivo)', category: 'live', mustResolve: true },
  {
    artist: 'Joaquín Sabina',
    title: '19 Días y 500 Noches (En Directo)',
    category: 'live',
    mustResolve: true,
  },

  // Remixes
  {
    artist: 'Lykke Li',
    title: 'I Follow Rivers (The Magician Remix)',
    category: 'remix',
    mustResolve: true,
    itunesPass: true,
  },
  {
    artist: 'Lana Del Rey',
    title: 'Summertime Sadness (Cedric Gervais Remix)',
    category: 'remix',
    mustResolve: true,
  },
  {
    artist: 'Mike Posner',
    title: 'I Took a Pill in Ibiza (Seeb Remix)',
    category: 'remix',
    mustResolve: true,
  },
];

class PreviewStrippingDeezerClient extends DeezerClient {
  override async searchTracks(
    query: DeezerSearchQuery,
    options?: DeezerSearchOptions,
  ): Promise<DeezerTrack[]> {
    const tracks = await super.searchTracks(query, options);
    return tracks.map((track) => ({ ...track, previewUrl: null }));
  }
}

function createSmokeConfig(): AppConfigService {
  return {
    catalogConcurrency: 4,
    httpTimeoutMs: 8_000,
  } as AppConfigService;
}

function proposalKey(proposal: CatalogTrackProposal): string {
  return `${proposal.artist.toLowerCase()}::${proposal.title.toLowerCase()}`;
}

function printPassSummary(
  label: string,
  cases: readonly SmokeTrackCase[],
  result: CatalogResolutionResult,
  elapsedMs: number,
): void {
  const unresolvedSet = new Set(result.unresolved.map((u) => proposalKey(u.proposal)));
  console.log(`\n=== ${label} (${(elapsedMs / 1000).toFixed(1)}s) ===`);
  console.log(
    `Stats: proposed=${result.stats.proposedCount} resolved=${result.stats.resolvedCount} ` +
      `unresolved=${result.unresolved.length} itunesFallback=${result.stats.fallbackUsedCount} ` +
      `missingPreview=${result.stats.missingPreviewCount}`,
  );

  for (const track of result.tracks) {
    const isrc = track.isrc ?? 'no-isrc';
    console.log(
      `  [OK] ${track.artist} - ${track.title} | isrc=${isrc} preview=${track.previewSource}`,
    );
  }

  for (const item of result.unresolved) {
    const matchedCase = cases.find((c) => proposalKey(c) === proposalKey(item.proposal));
    const tag = matchedCase?.mustResolve ? 'FAIL' : 'MISS';
    console.log(
      `  [${tag}] ${item.proposal.artist} - ${item.proposal.title} | reason=${item.reason}`,
    );
  }

  if (unresolvedSet.size === 0) {
    console.log('  Unresolved: none');
  }
}

async function main(): Promise<void> {
  const totalStart = Date.now();
  const config = createSmokeConfig();

  // Pass 1: normal resolution against live Deezer + iTunes fallback
  const pass1Service = new CatalogService(
    new DeezerClient(config),
    new ItunesClient(config),
    config,
  );
  const pass1Start = Date.now();
  const pass1Result = await pass1Service.resolveBatch(SMOKE_CATALOG_CASES, { concurrency: 4 });
  printPassSummary(
    'Pass 1: Live Deezer + iTunes',
    SMOKE_CATALOG_CASES,
    pass1Result,
    Date.now() - pass1Start,
  );

  // Pass 2: hide Deezer previews on a <= 10 track subset to stay well under iTunes's ~20 req/min limit
  const itunesCases = SMOKE_CATALOG_CASES.filter((c) => c.itunesPass);
  const pass2Service = new CatalogService(
    new PreviewStrippingDeezerClient(config),
    new ItunesClient(config),
    config,
  );
  const pass2Start = Date.now();
  const pass2Result = await pass2Service.resolveBatch(itunesCases, { concurrency: 2 });
  printPassSummary(
    'Pass 2: Forced iTunes fallback (Deezer previews hidden)',
    itunesCases,
    pass2Result,
    Date.now() - pass2Start,
  );

  const unresolvedKeys = new Set(pass1Result.unresolved.map((u) => proposalKey(u.proposal)));
  const failedMustResolve = SMOKE_CATALOG_CASES.filter(
    (c) => c.mustResolve && unresolvedKeys.has(proposalKey(c)),
  );

  const totalSec = ((Date.now() - totalStart) / 1000).toFixed(1);
  console.log(`\nTotal elapsed: ${totalSec}s`);

  if (failedMustResolve.length > 0) {
    console.error(
      `Smoke test failed: ${failedMustResolve.length} required track(s) did not resolve in Pass 1.`,
    );
    process.exitCode = 1;
    return;
  }

  if (pass2Result.stats.fallbackUsedCount === 0) {
    console.error('Smoke test failed: Pass 2 did not resolve any preview via iTunes fallback.');
    process.exitCode = 1;
    return;
  }

  console.log('Catalog smoke test passed.');
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
