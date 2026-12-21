import type {
  AvailabilityOffer,
  CastMember,
  Episode,
  ResolvedTitle,
  Season,
} from "@sofa/api/schemas";
import { deriveEmbyStatus } from "@sofa/db/queries/emby-library";
import {
  batchUpsertEpisodes,
  deleteSeasonsForTitle,
  deleteTitleById,
  ensureBrowseTitlesTransaction,
  getAvailabilityOffersForTitle,
  getEpisodesBySeasonIds,
  getEpisodesNeedingStillHash,
  getExistingSeasonInfo,
  getOldEpisodeStills,
  getSeasonEpisodesWithHashes,
  getSeasonsForTitle,
  getTitleByTmdbIdAndType,
  getTitleGenres,
  countEpisodesForTitle,
  getTitlesNeedingPosterHash,
  hasRecommendationsForTitle,
  hasSeasonForTitle,
  insertTitleReturning,
  markTvdbTranslated,
  nullifyEpisodeThumbHash,
  nullifySeasonThumbHash,
  setEpisodeFrenchTranslations,
  updateTitleFields,
  updateTrailerKey,
  upsertGenresTransaction,
  upsertRecommendationsTransaction,
  upsertSeasonReturning,
} from "@sofa/db/queries/metadata";
import { getTitleById } from "@sofa/db/queries/title";
import { getUserPlatformIds } from "@sofa/db/queries/user-platforms";
import type { titles } from "@sofa/db/schema";
import { createLogger } from "@sofa/logger";
import type { TmdbMovieDetails, TmdbTvDetails, TmdbVideo } from "@sofa/tmdb/client";
import {
  getMovieDetails,
  getRecommendations,
  getSimilar,
  getTvDetails,
  getTvSeasonDetails,
  getVideos,
  searchMovies,
  searchTv,
} from "@sofa/tmdb/client";
import { tmdbImageUrl } from "@sofa/tmdb/image";
import {
  getSeriesEpisodesTranslated,
  getSeriesTranslation,
  isTvdbConfigured,
} from "@sofa/tvdb/client";

import { refreshAvailability } from "./availability";
import { extractAndStoreColors, parseColorPalette } from "./colors";
import { getCastForTitle, refreshCredits } from "./credits";
import { getEmbyPublicUrl, getEmbyServerId, resolvePosterUrl } from "./emby";
import { reconcileEmbyWatchStatus } from "./emby-watch-reconciliation";
import {
  cacheEpisodeStills,
  cacheImagesForTitle,
  deleteOrphanedImage,
  imageCacheEnabled,
  loadImageBuffer,
} from "./image-cache";
import { generateProviderUrl } from "./providers";
import { notifySeriesStatusChanged } from "./push";
import {
  generateEpisodeThumbHash,
  generateSeasonThumbHash,
  generateTitleBackdropThumbHash,
  generateTitlePosterThumbHash,
} from "./thumbhash";

// 21.12, Sid (« des films dont le résumé est en anglais alors qu'il est en
// français dans Seerr ») : overviewFr n'est pas toujours français — la
// synchro Emby y recopie le résumé d'Emby (emby-library.ts), qui est parfois
// anglais, et il passait alors devant le résumé TMDB déjà en français.
// Mesuré le 21.12 : 125 séries et 3 films dans ce cas. On garde le premier
// texte qui n'a pas l'air anglais (comptage de petits mots courants), sinon
// l'ancien ordre.
const FR_WORDS = /\b(le|la|les|et|un|une|des|du|est|dans|qui|pour|sur|avec|son|sa|ses|au|aux)\b/gi;
const EN_WORDS = /\b(the|and|with|his|her|who|of|to|is|in|for|their|from|this|that)\b/gi;
const looksEnglish = (text: string) =>
  (text.match(EN_WORDS)?.length ?? 0) > (text.match(FR_WORDS)?.length ?? 0);

export function pickFrenchText(
  preferred: string | null | undefined,
  fallback: string | null | undefined,
): string | null {
  const a = preferred?.trim() ? preferred : null;
  const b = fallback?.trim() ? fallback : null;
  if (a && !looksEnglish(a)) return a;
  if (b && !looksEnglish(b)) return b;
  return a ?? b;
}


const log = createLogger("metadata");

async function mapWithConcurrency<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency: number,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = Array.from({ length: items.length });
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      try {
        results[idx] = { status: "fulfilled", value: await fn(items[idx]) };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

export async function updateTitleWithArtInvalidation(
  title: Pick<
    typeof titles.$inferSelect,
    "id" | "posterPath" | "backdropPath" | "posterThumbHash" | "backdropThumbHash" | "colorPalette"
  >,
  values: Partial<typeof titles.$inferInsert>,
) {
  const nextPosterPath = Object.hasOwn(values, "posterPath")
    ? (values.posterPath ?? null)
    : title.posterPath;
  const nextBackdropPath = Object.hasOwn(values, "backdropPath")
    ? (values.backdropPath ?? null)
    : title.backdropPath;

  const posterPathChanged = nextPosterPath !== title.posterPath;
  const backdropPathChanged = nextBackdropPath !== title.backdropPath;

  await updateTitleFields(title.id, {
    ...values,
    ...(posterPathChanged
      ? {
          posterThumbHash: null,
          colorPalette: null,
        }
      : {}),
    ...(backdropPathChanged
      ? {
          backdropThumbHash: null,
        }
      : {}),
  });

  if (posterPathChanged) deleteOrphanedImage("posters", title.posterPath);
  if (backdropPathChanged) deleteOrphanedImage("backdrops", title.backdropPath);
}

/** @internal */
export function extractMovieContentRating(movie: TmdbMovieDetails): string | null {
  const us = movie.release_dates?.results?.find((r) => r.iso_3166_1 === "US");
  if (!us) return null;
  for (const rd of us.release_dates ?? []) {
    if (rd.certification) return rd.certification;
  }
  return null;
}

/** @internal */
export function extractTvContentRating(show: TmdbTvDetails): string | null {
  const us = show.content_ratings?.results?.find((r) => r.iso_3166_1 === "US");
  return us?.rating || null;
}

/** Fire-and-forget enrichment tasks (availability, recommendations, art, credits, trailer) */
function fireAndForgetEnrichment(
  titleId: string,
  posterPath: string | null | undefined,
  backdropPath: string | null | undefined,
  type: "movie" | "tv",
) {
  refreshAvailability(titleId).catch((err) => log.warn("Availability enrichment failed:", err));
  refreshRecommendations(titleId).catch((err) =>
    log.warn("Recommendations enrichment failed:", err),
  );
  syncTitleArt(titleId, posterPath, backdropPath, type).catch((err) =>
    log.warn("Cache/thumbhash failed:", err),
  );
  refreshCredits(titleId).catch((err) => log.warn("Credits enrichment failed:", err));
  refreshTrailer(titleId).catch((err) => log.warn("Trailer enrichment failed:", err));
}

type ImportResult = ReturnType<typeof _getOrFetchTitleByTmdbId>;

/** In-flight import promises keyed by `${tmdbId}-${type}` — coalesces concurrent calls */
const inflightImports = new Map<string, ImportResult>();

export function getOrFetchTitleByTmdbId(tmdbId: number, type: "movie" | "tv"): ImportResult {
  const key = `${tmdbId}-${type}`;
  const inflight = inflightImports.get(key);
  if (inflight) {
    log.debug(`Import already in-flight for ${type} TMDB ${tmdbId}, coalescing`);
    return inflight;
  }

  const promise = _getOrFetchTitleByTmdbId(tmdbId, type).finally(() => {
    inflightImports.delete(key);
  }) as ImportResult;
  inflightImports.set(key, promise);
  return promise;
}

async function _getOrFetchTitleByTmdbId(tmdbId: number, type: "movie" | "tv") {
  log.debug(`Importing ${type} TMDB ${tmdbId}`);

  const [existing] = await getTitleByTmdbIdAndType(tmdbId, type);
  if (existing) {
    // Shell title — upgrade to full import
    if (!existing.lastFetchedAt) {
      if (type === "movie") {
        const movie = await getMovieDetails(tmdbId);
        await updateTitleWithArtInvalidation(existing, {
          title: movie.title ?? existing.title,
          originalTitle: movie.original_title,
          overview: movie.overview,
          releaseDate: movie.release_date || null,
          posterPath: movie.poster_path,
          backdropPath: movie.backdrop_path,
          popularity: movie.popularity,
          voteAverage: movie.vote_average,
          voteCount: movie.vote_count,
          status: movie.status,
          contentRating: extractMovieContentRating(movie),
          imdbId: movie.imdb_id ?? null,
          originalLanguage: movie.original_language ?? null,
          runtimeMinutes: movie.runtime ?? null,
          lastFetchedAt: new Date(),
        });
        await upsertGenresTransaction(existing.id, movie.genres ?? []);
        fireAndForgetEnrichment(existing.id, movie.poster_path, movie.backdrop_path, "movie");
        const [t] = await getTitleById(existing.id);
        return t;
      }

      // TV shell — fetch details + children
      const show = await getTvDetails(tmdbId);
      await updateTitleWithArtInvalidation(existing, {
        overview: show.overview,
        posterPath: show.poster_path,
        backdropPath: show.backdrop_path,
        status: show.status,
        contentRating: extractTvContentRating(show),
        tvdbId: show.external_ids?.tvdb_id ?? null,
        imdbId: show.external_ids?.imdb_id ?? null,
        originalLanguage: show.original_language ?? null,
        lastFetchedAt: new Date(),
      });
      await upsertGenresTransaction(existing.id, show.genres ?? []);
      await refreshTvChildren(existing.id, tmdbId, show.number_of_seasons);
      fireAndForgetEnrichment(existing.id, show.poster_path, show.backdrop_path, "tv");
      const [t] = await getTitleById(existing.id);
      return t;
    }

    // For fully-fetched TV shows, check if seasons are missing (e.g. prior failure)
    if (existing.type === "tv") {
      if (!(await hasSeasonForTitle(existing.id))) {
        const show = await getTvDetails(tmdbId);
        await upsertGenresTransaction(existing.id, show.genres ?? []);
        await refreshTvChildren(existing.id, tmdbId, show.number_of_seasons);
        fireAndForgetEnrichment(existing.id, show.poster_path, show.backdrop_path, "tv");
        const [t] = await getTitleById(existing.id);
        return t;
      }
    }

    return existing;
  }

  const now = new Date();

  if (type === "movie") {
    const movie = await getMovieDetails(tmdbId);
    const [row] = await insertTitleReturning({
      tmdbId: movie.id,
      type: "movie",
      title: movie.title ?? "",
      originalTitle: movie.original_title,
      overview: movie.overview,
      releaseDate: movie.release_date || null,
      posterPath: movie.poster_path,
      backdropPath: movie.backdrop_path,
      popularity: movie.popularity,
      voteAverage: movie.vote_average,
      voteCount: movie.vote_count,
      status: movie.status,
      contentRating: extractMovieContentRating(movie),
      imdbId: movie.imdb_id ?? null,
      originalLanguage: movie.original_language ?? null,
      runtimeMinutes: movie.runtime ?? null,
      lastFetchedAt: now,
    });
    if (!row) return undefined;
    await upsertGenresTransaction(row.id, movie.genres ?? []);
    fireAndForgetEnrichment(row.id, movie.poster_path, movie.backdrop_path, "movie");
    log.info(`Imported movie "${movie.title}" (TMDB ${tmdbId})`);
    return row;
  }

  const show = await getTvDetails(tmdbId);
  const [row] = await insertTitleReturning({
    tmdbId: show.id,
    tvdbId: show.external_ids?.tvdb_id ?? null,
    type: "tv",
    title: show.name ?? "",
    originalTitle: show.original_name,
    overview: show.overview,
    firstAirDate: show.first_air_date || null,
    posterPath: show.poster_path,
    backdropPath: show.backdrop_path,
    popularity: show.popularity,
    voteAverage: show.vote_average,
    voteCount: show.vote_count,
    status: show.status,
    contentRating: extractTvContentRating(show),
    imdbId: show.external_ids?.imdb_id ?? null,
    originalLanguage: show.original_language ?? null,
    lastFetchedAt: now,
  });
  if (!row) return undefined;
  await upsertGenresTransaction(row.id, show.genres ?? []);

  await refreshTvChildren(row.id, tmdbId, show.number_of_seasons);
  fireAndForgetEnrichment(row.id, show.poster_path, show.backdrop_path, "tv");
  log.info(`Imported TV show "${show.name}" (TMDB ${tmdbId})`);
  return row;
}

export async function refreshTitle(titleId: string) {
  const [title] = await getTitleById(titleId);
  if (!title) return null;

  const now = new Date();

  if (title.type === "movie") {
    const movie = await getMovieDetails(title.tmdbId);
    await updateTitleWithArtInvalidation(title, {
      title: movie.title,
      originalTitle: movie.original_title,
      overview: movie.overview,
      releaseDate: movie.release_date || null,
      posterPath: movie.poster_path,
      backdropPath: movie.backdrop_path,
      popularity: movie.popularity,
      voteAverage: movie.vote_average,
      voteCount: movie.vote_count,
      status: movie.status,
      contentRating: extractMovieContentRating(movie),
      imdbId: movie.imdb_id ?? null,
      originalLanguage: movie.original_language ?? null,
      runtimeMinutes: movie.runtime ?? null,
      lastFetchedAt: now,
    });
    await upsertGenresTransaction(titleId, movie.genres ?? []);
  } else {
    const show = await getTvDetails(title.tmdbId);
    const previousStatus = title.status;
    await updateTitleWithArtInvalidation(title, {
      title: show.name,
      originalTitle: show.original_name,
      overview: show.overview,
      firstAirDate: show.first_air_date || null,
      posterPath: show.poster_path,
      backdropPath: show.backdrop_path,
      popularity: show.popularity,
      voteAverage: show.vote_average,
      voteCount: show.vote_count,
      status: show.status,
      contentRating: extractTvContentRating(show),
      tvdbId: show.external_ids?.tvdb_id ?? null,
      imdbId: show.external_ids?.imdb_id ?? null,
      originalLanguage: show.original_language ?? null,
      lastFetchedAt: now,
    });
    await upsertGenresTransaction(titleId, show.genres ?? []);
    await refreshTvChildren(titleId, title.tmdbId, show.number_of_seasons);

    // Skip the very first fetch (previousStatus null) — everything "changes"
    // from unknown to something, that's not a real transition worth paging
    // her about.
    if (previousStatus && show.status && show.status !== previousStatus) {
      notifySeriesStatusChanged(
        titleId,
        show.name ?? title.title,
        previousStatus,
        show.status,
      ).catch((err) => log.debug("Status-change push notification failed:", err));
    }
  }

  const [updated] = await getTitleById(titleId);
  if (updated) {
    syncTitleArt(
      updated.id,
      updated.posterPath,
      updated.backdropPath,
      updated.type as "movie" | "tv",
    ).catch((err) => log.debug("Cache/thumbhash failed:", err));
    refreshTrailer(updated.id).catch((err) => log.debug("Trailer enrichment failed:", err));
    refreshCredits(updated.id).catch((err) => log.debug("Credits enrichment failed:", err));
  }
  return updated;
}

// 31.10, Sid ("j'ai des trucs complètement faux alors qu'ils sont juste
// dans sonarr et dans emby... comme le prisonnier, brothers et la loi et
// l'ordre... faut que je puisse aller chercher le truc juste sur tvdb ou
// tmdb") - manual re-match for the ambiguous-title case: several shows
// share the same title across decades/countries, and resolveShowTmdbId's
// automatic crossref (imports/resolve.ts) can land on the wrong one even
// within its existing year-plausibility guard. Search lets her pick the
// right TMDB entry by hand; rematchTitle repoints the existing title row
// at it and reuses refreshTitle for the actual refetch, so the title's
// own internal id - and everything that already references it (watch
// progress, library file matches) - stays intact.
export async function searchTitleCandidates(
  type: "movie" | "tv",
  query: string,
): Promise<
  {
    tmdbId: number;
    title: string;
    year: number | null;
    overview: string | null;
    posterUrl: string | null;
  }[]
> {
  if (type === "movie") {
    const result = await searchMovies(query);
    return (result.results ?? []).map((m) => ({
      tmdbId: m.id,
      title: m.title ?? "",
      year: m.release_date ? new Date(m.release_date).getFullYear() : null,
      overview: m.overview ?? null,
      posterUrl: m.poster_path ? tmdbImageUrl(m.poster_path, "posters") : null,
    }));
  }
  const result = await searchTv(query);
  return (result.results ?? []).map((s) => ({
    tmdbId: s.id,
    title: s.name ?? "",
    year: s.first_air_date ? new Date(s.first_air_date).getFullYear() : null,
    overview: s.overview ?? null,
    posterUrl: s.poster_path ? tmdbImageUrl(s.poster_path, "posters") : null,
  }));
}

export class TitleRematchConflictError extends Error {
  constructor(public readonly conflictingTitle: string) {
    super(`TMDB id is already matched to another title: "${conflictingTitle}"`);
  }
}

export async function rematchTitle(titleId: string, newTmdbId: number) {
  const [title] = await getTitleById(titleId);
  if (!title) return null;

  const [conflict] = await getTitleByTmdbIdAndType(newTmdbId, title.type as "movie" | "tv");
  if (conflict && conflict.id !== titleId) {
    // 31.10, Sid ("un outil pour que je puisse fusionner... ou supprimer
    // le faux" - real case: moving a show to a different Emby library
    // in-place leaves its OLD title row behind, still holding the TMDB
    // id, now pointing at nothing - "Prisoner" under the old "CARBA
    // SERIES" library, moved elsewhere, 0 watchedCount across every
    // user, a pure duplicate). A title no longer live in Emby has no
    // reason to keep exclusive claim on a TMDB id - clear it out of the
    // way instead of blocking. Two titles BOTH still in Emby sharing a
    // TMDB id is the real conflict this guard exists for; that still
    // throws, since auto-deleting an active library title would be
    // destructive.
    if (!conflict.inEmbyLibrary) {
      log.info(
        `Clearing stale duplicate "${conflict.title}" (${conflict.id}, no longer in Emby) to free TMDB ${newTmdbId} for re-match`,
      );
      await deleteTitleById(conflict.id);
    } else {
      throw new TitleRematchConflictError(conflict.title);
    }
  }

  if (title.type === "tv") {
    // See deleteSeasonsForTitle's own comment (packages/db) - the old
    // seasons belong to whatever show this used to be wrongly matched
    // to, not the new one. refreshTitle below rebuilds them from scratch
    // against the new tmdbId, same as a brand new import would.
    await deleteSeasonsForTitle(titleId);
  }

  await updateTitleFields(titleId, { tmdbId: newTmdbId });
  log.info(`Re-matched title "${title.title}" (${titleId}) to TMDB ${newTmdbId}`);
  const updated = await refreshTitle(titleId);

  // 01.11, Sid ("pour que je perde pas le statut de lecture aussi") -
  // deleteSeasonsForTitle above cascades to episodes and their
  // userEpisodeWatches, which is correct (that watch history belonged
  // to episodes of the wrong show) - but if she'd genuinely watched real
  // episodes of the CORRECT show under the old (wrong) metadata, that
  // real progress is now gone too, with nothing left to derive it from
  // locally. reconcileEmbyWatchStatus already exists as the 6h safety
  // net for exactly this shape of gap (webhook/data loss vs. Emby's own
  // "played" truth) - running it right now instead of waiting up to 6h
  // backfills any real watch progress against the freshly rebuilt
  // episodes immediately. Fire-and-forget: global in scope (every
  // linked user, not just this title), shouldn't block the rematch
  // response on it.
  if (title.type === "tv") {
    reconcileEmbyWatchStatus().catch((err) =>
      log.warn("Post-rematch Emby watch reconciliation failed:", err),
    );
  }

  return updated;
}

export async function refreshTvChildren(titleId: string, tmdbId: number, numberOfSeasons: number) {
  // Fetch seasons with limited concurrency to stay within TMDB's 40 req/s limit
  const seasonNumbers = Array.from({ length: numberOfSeasons }, (_, i) => i + 1);
  const fetched = await mapWithConcurrency(
    seasonNumbers,
    (sn) => getTvSeasonDetails(tmdbId, sn),
    5,
  );

  const now = new Date();

  for (let i = 0; i < seasonNumbers.length; i++) {
    const result = fetched[i];
    const sn = seasonNumbers[i];
    if (result.status === "rejected") {
      log.error(`Failed to fetch season ${sn} for TMDB ${tmdbId}:`, result.reason);
      continue;
    }

    const seasonData = result.value;

    const [existingSeason] = await getExistingSeasonInfo(titleId, sn);

    const [seasonRow] = await upsertSeasonReturning({
      titleId,
      seasonNumber: seasonData.season_number,
      name: seasonData.name ?? null,
      overview: seasonData.overview ?? null,
      posterPath: seasonData.poster_path ?? null,
      airDate: seasonData.air_date ?? null,
      lastFetchedAt: now,
    });
    if (!seasonRow) continue;

    // Snapshot existing episode still paths before upsert so we can detect changes
    const oldEpStills = await getOldEpisodeStills(existingSeason?.id ?? seasonRow.id);

    // Batch all episode upserts in a single transaction per season
    const eps = seasonData.episodes ?? [];
    await batchUpsertEpisodes(
      seasonRow.id,
      eps.map((ep) => ({
        episode_number: ep.episode_number,
        name: ep.name ?? null,
        overview: ep.overview ?? null,
        still_path: ep.still_path ?? null,
        air_date: ep.air_date ?? null,
        runtime: ep.runtime,
      })),
    );

    // Clear stale hashes when image paths change during the upsert.
    // Full hash (re)generation is handled by syncTitleArt() after
    // cache warming, so we only need to null out stale values here.
    if ((existingSeason?.posterPath ?? null) !== (seasonData.poster_path ?? null)) {
      await nullifySeasonThumbHash(seasonRow.id);
      deleteOrphanedImage("posters", existingSeason?.posterPath ?? null);
    }
    const seasonEps = await getSeasonEpisodesWithHashes(seasonRow.id);
    for (const ep of seasonEps) {
      const oldStill = oldEpStills.get(ep.episodeNumber);
      if (oldStill !== ep.stillPath) {
        if (ep.stillThumbHash) await nullifyEpisodeThumbHash(ep.id);
        deleteOrphanedImage("stills", oldStill ?? null);
      }
    }
  }
}

export async function refreshRecommendations(titleId: string) {
  const [title] = await getTitleById(titleId);
  if (!title) return;

  const now = new Date();

  // Fetch both recommendations and similar
  const [recs, similar] = await Promise.all([
    getRecommendations(title.tmdbId, title.type),
    getSimilar(title.tmdbId, title.type),
  ]);

  const recsResults = recs.results ?? [];
  const similarResults = similar.results ?? [];

  log.debug(
    `Fetched ${recsResults.length} recommendations and ${similarResults.length} similar for title ${titleId}`,
  );

  // Collect all valid results with their source/rank
  interface RecItem {
    result: (typeof recsResults)[number];
    type: "movie" | "tv";
    source: "tmdb_recommendations" | "tmdb_similar";
    rank: number;
  }
  const allItems: RecItem[] = [];
  for (let i = 0; i < recsResults.length && i < 20; i++) {
    const r = recsResults[i];
    const type = r.media_type ?? title.type;
    if (type === "movie" || type === "tv") {
      allItems.push({
        result: r,
        type,
        source: "tmdb_recommendations",
        rank: i + 1,
      });
    }
  }
  for (let i = 0; i < similarResults.length && i < 20; i++) {
    const r = similarResults[i];
    const type = r.media_type ?? title.type;
    if (type === "movie" || type === "tv") {
      allItems.push({ result: r, type, source: "tmdb_similar", rank: i + 1 });
    }
  }

  if (allItems.length === 0) return;

  const uniqueTitles = new Map<
    number,
    {
      tmdbId: number;
      type: "movie" | "tv";
      title: string;
      originalTitle: string | null;
      overview: string | null;
      releaseDate: string | null;
      firstAirDate: string | null;
      posterPath: string | null;
      backdropPath: string | null;
      popularity: number | null;
      voteAverage: number | null;
      voteCount: number | null;
    }
  >();
  for (const item of allItems) {
    if (uniqueTitles.has(item.result.id)) continue;
    uniqueTitles.set(item.result.id, {
      tmdbId: item.result.id,
      type: item.type,
      title: item.result.title ?? item.result.name ?? "Unknown",
      originalTitle: item.result.original_title ?? item.result.original_name ?? null,
      overview: item.result.overview ?? null,
      releaseDate: item.result.release_date ?? null,
      firstAirDate: item.result.first_air_date ?? null,
      posterPath: item.result.poster_path ?? null,
      backdropPath: item.result.backdrop_path ?? null,
      popularity: item.result.popularity ?? null,
      voteAverage: item.result.vote_average ?? null,
      voteCount: item.result.vote_count ?? null,
    });
  }

  const titleIdMap = await upsertRecommendationsTransaction(
    titleId,
    uniqueTitles,
    allItems.map((item) => ({
      tmdbId: item.result.id,
      source: item.source,
      rank: item.rank,
    })),
    now,
  );

  // Fire-and-forget thumbhash generation for recommendation titles missing one
  const recTitleIds = [
    ...new Set(allItems.map((i) => titleIdMap.get(i.result.id)).filter(Boolean)),
  ] as string[];
  if (recTitleIds.length > 0) {
    const needingHash = await getTitlesNeedingPosterHash(recTitleIds);
    for (const t of needingHash) {
      generateTitlePosterThumbHash(t.id, t.posterPath).catch((err) =>
        log.debug("Recommendation poster thumbhash failed:", err),
      );
    }
  }
}

/** Fetch seasons from the DB, building the Season[] structure. */
async function fetchSeasonsFromDb(titleId: string): Promise<Season[]> {
  const seasonRows = await getSeasonsForTitle(titleId);

  if (seasonRows.length === 0) return [];

  const seasonIds = seasonRows.map((s) => s.id);
  const allEps = await getEpisodesBySeasonIds(seasonIds);

  const epsBySeason = new Map<string, Episode[]>();
  for (const ep of allEps) {
    const arr = epsBySeason.get(ep.seasonId) ?? [];
    arr.push({
      id: ep.id,
      episodeNumber: ep.episodeNumber,
      // French (TVDB) takes priority over the TMDB text when present —
      // see packages/tvdb and hydrateFrenchEpisodeTranslations().
      name: ep.nameFr ?? ep.name,
      overview: pickFrenchText(ep.overviewFr, ep.overview),
      stillPath: tmdbImageUrl(ep.stillPath, "stills"),
      stillThumbHash: ep.stillThumbHash,
      airDate: ep.airDate,
      runtimeMinutes: ep.runtimeMinutes,
    });
    epsBySeason.set(ep.seasonId, arr);
  }

  return seasonRows.map((s) => ({
    id: s.id,
    seasonNumber: s.seasonNumber,
    name: s.name,
    episodes: epsBySeason.get(s.id) ?? [],
  }));
}

/**
 * Best-effort backfill of French episode name/overview from TVDB, layered
 * over the (usually English-only) TMDB text — see packages/tvdb. Runs in
 * the background like ensureEnriched below: never blocks the current page
 * load, and only marks the title as translated on success so a transient
 * failure gets retried on the next view instead of getting stuck untranslated.
 */
// Guards against two near-simultaneous requests for the same title (e.g. the
// route loader and a client refetch) both seeing tvdbTranslatedAt as null
// and kicking off a duplicate TVDB fetch+write in parallel.
const tvdbHydrationsInFlight = new Set<string>();

// Daily soaps/talk shows can have thousands of episodes (e.g. "The Bold and
// the Beautiful" — 8,580 on TVDB). Fetching+parsing that many translations
// and writing them via bun:sqlite's synchronous driver is a multi-second
// unyielding block on Sofa's single JS thread (measured: ~12.7s, enough to
// fail the container health check) — same "unbounded work scales with
// library size" bug family already hit twice elsewhere in Sofa. These shows
// get the (cheap, single-call) series overview only; per-episode
// translation isn't worth the cost here anyway (daily episodes rarely have
// individually meaningful synopses).
const EPISODE_HYDRATION_CAP = 1000;

export async function hydrateFrenchEpisodeTranslations(
  titleId: string,
  tvdbId: number,
): Promise<void> {
  if (!isTvdbConfigured() || tvdbHydrationsInFlight.has(titleId)) return;
  tvdbHydrationsInFlight.add(titleId);
  const start = Date.now();
  try {
    const seriesTranslation = await getSeriesTranslation(tvdbId, "fra");
    if (seriesTranslation.overview) {
      await updateTitleFields(titleId, { overviewFr: seriesTranslation.overview });
    }
    const episodeCount = await countEpisodesForTitle(titleId);
    if (episodeCount > EPISODE_HYDRATION_CAP) {
      await markTvdbTranslated(titleId);
      log.info(
        `Skipped TVDB episode translation for title ${titleId} (tvdbId ${tvdbId}): ${episodeCount} episodes exceeds the ${EPISODE_HYDRATION_CAP} cap`,
      );
      return;
    }
    const translations = await getSeriesEpisodesTranslated(tvdbId, "fra");
    if (translations.length > 0) {
      const seasonRows = await getSeasonsForTitle(titleId);
      const seasonIdByNumber = new Map(seasonRows.map((s) => [s.seasonNumber, s.id]));
      const updates = translations
        .map((t) => {
          const seasonId = seasonIdByNumber.get(t.seasonNumber);
          if (!seasonId) return null;
          return {
            seasonId,
            episodeNumber: t.episodeNumber,
            nameFr: t.name,
            overviewFr: t.overview,
          };
        })
        .filter((u): u is NonNullable<typeof u> => u !== null);
      await setEpisodeFrenchTranslations(updates);
    }
    await markTvdbTranslated(titleId);
    log.info(
      `TVDB hydration done for title ${titleId} (tvdbId ${tvdbId}): ${translations.length} episodes in ${Date.now() - start}ms`,
    );
  } finally {
    tvdbHydrationsInFlight.delete(titleId);
  }
}

/**
 * Ensure a TV title is fully hydrated (seasons/episodes fetched from TMDB).
 * Returns the hydrated seasons data.
 */
export async function ensureTvHydrated(titleId: string): Promise<Season[]> {
  const [title] = await getTitleById(titleId);
  if (!title || title.type !== "tv") return [];

  const { tmdbId } = title;

  // Shell title: fetch details + children
  if (!title.lastFetchedAt) {
    try {
      const show = await getTvDetails(tmdbId);
      await updateTitleWithArtInvalidation(title, {
        overview: show.overview,
        posterPath: show.poster_path,
        backdropPath: show.backdrop_path,
        status: show.status,
        contentRating: extractTvContentRating(show),
        imdbId: show.external_ids?.imdb_id ?? null,
        originalLanguage: show.original_language ?? null,
        lastFetchedAt: new Date(),
      });
      await upsertGenresTransaction(titleId, show.genres ?? []);
      await refreshTvChildren(titleId, tmdbId, show.number_of_seasons);
    } catch (err) {
      log.debug(`Failed to hydrate shell TV title ${titleId}:`, err);
    }
  }

  let result = await fetchSeasonsFromDb(titleId);

  // Retry hydration when seasons are still missing
  if (result.length === 0) {
    try {
      const show = await getTvDetails(tmdbId);
      await refreshTvChildren(titleId, tmdbId, show.number_of_seasons);
      result = await fetchSeasonsFromDb(titleId);
    } catch (err) {
      log.debug(`Failed to backfill missing seasons for title ${titleId}:`, err);
    }
  }

  return result;
}

/**
 * Ensure a title has all enrichment data. Accepts already-read data to avoid
 * redundant queries — only does lightweight existence checks for data not
 * already loaded (recommendations). Returns true if any work was performed.
 */
// 21.08: wrapping each fire-and-forget enrichment task with timing at `warn`
// — investigating a recurring freeze (main JS thread pegged ~100% for
// 10s-100+s, confirmed via /proc, self-resolving) that direct isolated calls
// to the "obvious" suspects (library/recommendations queries) never
// reproduce. These tasks run detached from the request that triggered them
// (see getOrFetchTitle), so a slow one here wouldn't show up in that
// request's own timing — only in whatever unlucky *other* request happens
// to be sharing the single JS thread while it runs.
function timedTask(label: string, titleName: string, task: Promise<unknown>): Promise<unknown> {
  const start = performance.now();
  return task
    .catch((err) => log.debug(`${label} enrichment failed for "${titleName}":`, err))
    .finally(() => {
      const ms = Math.round(performance.now() - start);
      if (ms > 500) log.warn(`Slow enrichment task [${label}] for "${titleName}": ${ms}ms`);
    });
}

async function ensureEnriched(
  titleId: string,
  title: typeof titles.$inferSelect,
  existing: { hasCast: boolean; hasAvailability: boolean },
): Promise<boolean> {
  const tasks: Promise<unknown>[] = [];

  if (!existing.hasCast) {
    tasks.push(timedTask("credits", title.title, refreshCredits(titleId)));
  }

  if (!existing.hasAvailability) {
    tasks.push(timedTask("availability", title.title, refreshAvailability(titleId)));
  }

  // Recommendations are loaded separately (Suspense), so check here
  if (!(await hasRecommendationsForTitle(titleId))) {
    tasks.push(timedTask("recommendations", title.title, refreshRecommendations(titleId)));
  }

  const needsTitleArtSync =
    (!title.posterPath && (!!title.posterThumbHash || !!title.colorPalette)) ||
    (!!title.posterPath && (!title.posterThumbHash || !title.colorPalette)) ||
    (!title.backdropPath && !!title.backdropThumbHash) ||
    (!!title.backdropPath && !title.backdropThumbHash);

  if (needsTitleArtSync) {
    tasks.push(
      timedTask(
        "title-art",
        title.title,
        syncTitleArt(titleId, title.posterPath, title.backdropPath, title.type as "movie" | "tv"),
      ),
    );
  }

  if (!title.trailerVideoKey) {
    tasks.push(timedTask("trailer", title.title, refreshTrailer(titleId)));
  }

  if (tasks.length > 0) {
    log.debug(`Backfilling ${tasks.length} enrichment task(s) for "${title.title}"`);
    await Promise.all(tasks);
    return true;
  }
  return false;
}

const STREAM_TYPES = new Set(["flatrate", "free", "ads"]);
const STREAM_PRIORITY: Record<string, number> = { flatrate: 0, free: 1, ads: 2 };
const PURCHASE_PRIORITY: Record<string, number> = { rent: 0, buy: 1 };

async function readAvailability(
  titleId: string,
  titleName: string,
  userPlatformIds?: Set<string>,
): Promise<AvailabilityOffer[]> {
  const raw = await getAvailabilityOffersForTitle(titleId);

  // Group by platformId to deduplicate
  const byPlatform = new Map<string, (typeof raw)[number][]>();
  for (const offer of raw) {
    let list = byPlatform.get(offer.platformId);
    if (!list) {
      list = [];
      byPlatform.set(offer.platformId, list);
    }
    list.push(offer);
  }

  const result: AvailabilityOffer[] = [];

  for (const [platformId, offers] of byPlatform) {
    const streamOffers = offers.filter((o) => STREAM_TYPES.has(o.offerType));
    const purchaseOffers = offers.filter((o) => !STREAM_TYPES.has(o.offerType));

    // Emit one "stream" entry per platform (best offer type wins)
    if (streamOffers.length > 0) {
      const best = streamOffers.sort(
        (a, b) => (STREAM_PRIORITY[a.offerType] ?? 99) - (STREAM_PRIORITY[b.offerType] ?? 99),
      )[0];
      result.push({
        platformId,
        providerName: best.providerName,
        logoPath: tmdbImageUrl(best.logoPath, "logos"),
        offerType: "stream",
        watchUrl: generateProviderUrl(best.urlTemplate, titleName),
        isUserSubscribed: userPlatformIds ? userPlatformIds.has(platformId) : false,
      });
    }

    // Emit one "purchase" entry per platform (rent preferred over buy)
    if (purchaseOffers.length > 0) {
      const best = purchaseOffers.sort(
        (a, b) => (PURCHASE_PRIORITY[a.offerType] ?? 99) - (PURCHASE_PRIORITY[b.offerType] ?? 99),
      )[0];
      result.push({
        platformId,
        providerName: best.providerName,
        logoPath: tmdbImageUrl(best.logoPath, "logos"),
        offerType: "purchase",
        watchUrl: generateProviderUrl(best.urlTemplate, titleName),
        isUserSubscribed: userPlatformIds ? userPlatformIds.has(platformId) : false,
      });
    }
  }

  return result;
}

export async function getOrFetchTitle(
  id: string,
  userId?: string,
): Promise<{
  title: ResolvedTitle;
  seasons: Season[];
  availability: AvailabilityOffer[];
  cast: CastMember[];
  embyServerId: string | null;
  embyUrl: string | null;
} | null> {
  let [title] = await getTitleById(id);
  if (!title) return null;

  // If this is a shell movie title, fetch full details now (movies are fast)
  if (title.type === "movie" && !title.lastFetchedAt) {
    try {
      const movie = await getMovieDetails(title.tmdbId);
      await updateTitleWithArtInvalidation(title, {
        title: movie.title,
        originalTitle: movie.original_title,
        overview: movie.overview,
        releaseDate: movie.release_date || null,
        posterPath: movie.poster_path,
        backdropPath: movie.backdrop_path,
        popularity: movie.popularity,
        voteAverage: movie.vote_average,
        voteCount: movie.vote_count,
        status: movie.status,
        contentRating: extractMovieContentRating(movie),
        imdbId: movie.imdb_id ?? null,
        originalLanguage: movie.original_language ?? null,
        runtimeMinutes: movie.runtime ?? null,
        lastFetchedAt: new Date(),
      });
      await upsertGenresTransaction(id, movie.genres ?? []);
      const [refetched] = await getTitleById(id);
      title = refetched ?? title;
    } catch (err) {
      log.debug(`Failed to hydrate shell movie title ${id}:`, err);
    }
  }

  // 21.12, Sid (« les recherches de films et séries… restent en anglais ») :
  // un titre n'était lu sur TMDB qu'une fois ; s'il n'avait pas encore de
  // résumé français ce jour-là, il restait en anglais pour toujours (~19 700
  // titres, dont ~8 % ont aujourd'hui leur français sur TMDB). À l'ouverture
  // de la fiche, on revérifie au plus une fois par semaine.
  if (
    pickFrenchText(title.overviewFr, title.overview) !== null &&
    looksEnglish(pickFrenchText(title.overviewFr, title.overview) ?? "")
  ) {
    const lastMs = title.lastFetchedAt ? new Date(title.lastFetchedAt).getTime() : 0;
    if (Date.now() - lastMs > 7 * 24 * 60 * 60 * 1000) {
      try {
        const fresh =
          title.type === "movie"
            ? await getMovieDetails(title.tmdbId)
            : await getTvDetails(title.tmdbId);
        const fr = fresh.overview?.trim();
        const values: { lastFetchedAt: Date; overview?: string } = { lastFetchedAt: new Date() };
        if (fr && !looksEnglish(fr)) values.overview = fr;
        await updateTitleFields(title.id, values);
        title = { ...title, ...values };
      } catch (err) {
        log.debug(`French overview refresh failed for ${id}:`, err);
      }
    }
  }

  // For TV titles, hydrate seasons inline if needed
  let titleSeasons: Season[] = [];
  if (title.type === "tv") {
    titleSeasons = title.lastFetchedAt ? await fetchSeasonsFromDb(id) : [];
    if (titleSeasons.length === 0) {
      titleSeasons = await ensureTvHydrated(id);
    }
    if (title.tvdbId && !title.tvdbTranslatedAt) {
      hydrateFrenchEpisodeTranslations(id, title.tvdbId).catch((err) =>
        log.warn(`Failed to fetch TVDB French translations for "${title.title}":`, err),
      );
    }
  }

  // Read enrichment data, then backfill anything missing
  const userPlatformIdSet = userId ? new Set(await getUserPlatformIds(userId)) : undefined;
  const availability = await readAvailability(title.id, title.title, userPlatformIdSet);
  const cast = await getCastForTitle(id);

  if (title.lastFetchedAt) {
    // Don't block the response on enrichment (TMDB network calls for
    // credits/availability/recommendations/art/trailer): return what's
    // already cached now, and backfill in the background. The next view
    // of this title will pick up anything that was missing.
    ensureEnriched(id, title, {
      hasCast: cast.length > 0,
      hasAvailability: availability.length > 0,
    }).catch((err) => log.debug(`Background enrichment failed for "${title.title}":`, err));
  }

  const palette = parseColorPalette(title.colorPalette);

  const titleGenreRows = await getTitleGenres(id);

  const resolvedTitle: ResolvedTitle = {
    id: title.id,
    tmdbId: title.tmdbId,
    type: title.type as "movie" | "tv",
    title: title.title,
    originalTitle: title.originalTitle,
    // French (TVDB) over English (TMDB) — same convention as episode text.
    overview: pickFrenchText(title.overviewFr, title.overview),
    releaseDate: title.releaseDate,
    firstAirDate: title.firstAirDate,
    posterPath: resolvePosterUrl(tmdbImageUrl(title.posterPath, "posters"), title.embyItemId),
    posterThumbHash: title.posterThumbHash,
    backdropPath: tmdbImageUrl(title.backdropPath, "backdrops"),
    backdropThumbHash: title.backdropThumbHash,
    popularity: title.popularity,
    voteAverage: title.voteAverage,
    voteCount: title.voteCount,
    status: title.status,
    contentRating: title.contentRating,
    imdbId: title.imdbId,
    tvdbId: title.tvdbId,
    originalLanguage: title.originalLanguage,
    runtimeMinutes: title.runtimeMinutes,
    colorPalette: palette,
    trailerVideoKey: title.trailerVideoKey,
    genres: titleGenreRows.map((r) => r.name),
    embyStatus: deriveEmbyStatus(title.inEmbyLibrary, title.embyItemId),
    embyLibraryName: title.embyLibraryName,
    embyItemId: title.embyItemId,
  };

  const embyServerId = title.inEmbyLibrary ? await getEmbyServerId() : null;

  return {
    title: resolvedTitle,
    seasons: titleSeasons,
    availability,
    cast,
    embyServerId,
    embyUrl: getEmbyPublicUrl(),
  };
}

export function pickBestTrailer(videos: TmdbVideo[]): string | null {
  let candidates = videos.filter((v) => v.site === "YouTube");
  if (candidates.length === 0) return null;

  // Prefer English, fall back to any language
  const english = candidates.filter((v) => v.iso_639_1 === "en");
  if (english.length > 0) candidates = english;

  const byDate = (a: TmdbVideo, b: TmdbVideo) =>
    (b.published_at ?? "").localeCompare(a.published_at ?? "");

  // Tier 1: official trailers
  const officialTrailers = candidates
    .filter((v) => v.official && v.type === "Trailer")
    .sort(byDate);
  if (officialTrailers.length > 0) return officialTrailers[0].key ?? null;

  // Tier 2: any trailer
  const trailers = candidates.filter((v) => v.type === "Trailer").sort(byDate);
  if (trailers.length > 0) return trailers[0].key ?? null;

  // Tier 3: teasers
  const teasers = candidates.filter((v) => v.type === "Teaser").sort(byDate);
  if (teasers.length > 0) return teasers[0].key ?? null;

  return null;
}

export async function refreshTrailer(titleId: string) {
  const [title] = await getTitleById(titleId);
  if (!title) return;

  try {
    const response = await getVideos(title.tmdbId, title.type);
    const key = pickBestTrailer(response.results ?? []);
    await updateTrailerKey(titleId, key);
    log.debug(`Trailer for "${title.title}": ${key ? `YouTube ${key}` : "none found"}`);
  } catch (err) {
    log.debug(`Failed to fetch trailer for title ${titleId}:`, err);
  }
}

async function generateMissingTvChildThumbHashes(titleId: string) {
  const titleSeasons = await getSeasonsForTitle(titleId);

  const hashTasks: Promise<unknown>[] = [];

  for (const s of titleSeasons) {
    if (s.posterPath && !s.posterThumbHash) {
      hashTasks.push(generateSeasonThumbHash(s.id, s.posterPath));
    }
  }

  const seasonIds = titleSeasons.map((s) => s.id);
  if (seasonIds.length > 0) {
    const epsNeedingHash = await getEpisodesNeedingStillHash(seasonIds);
    for (const ep of epsNeedingHash) {
      hashTasks.push(generateEpisodeThumbHash(ep.id, ep.stillPath));
    }
  }

  await Promise.all(hashTasks);
}

export async function syncTvChildArt(titleId: string, options?: { warmCache?: boolean }) {
  if (options?.warmCache !== false && imageCacheEnabled()) {
    await Promise.all([cacheImagesForTitle(titleId), cacheEpisodeStills(titleId)]);
  }

  await generateMissingTvChildThumbHashes(titleId);
}

/**
 * Warm the image cache for a title, then derive poster colors and thumbhashes.
 * Sequencing avoids duplicate TMDB downloads on cold caches.
 */
async function syncTitleArt(
  titleId: string,
  posterPath: string | null | undefined,
  backdropPath: string | null | undefined,
  type: "movie" | "tv",
) {
  if (imageCacheEnabled()) {
    await cacheImagesForTitle(titleId);
    if (type === "tv") {
      await cacheEpisodeStills(titleId);
    }
  }

  const posterBuffer = posterPath ? await loadImageBuffer(posterPath, "posters") : undefined;

  // Title poster colors + thumbhash, then backdrop thumbhash
  await Promise.all([
    extractAndStoreColors(titleId, posterPath ?? null, posterBuffer),
    generateTitlePosterThumbHash(titleId, posterPath ?? null, posterBuffer),
    generateTitleBackdropThumbHash(titleId, backdropPath ?? null),
  ]);

  if (type === "tv") {
    await syncTvChildArt(titleId, { warmCache: false });
  }
}

// ─── Browse batch upsert ─────────────────────────────────────

interface BrowseTitleInput {
  tmdbId: number;
  type: "movie" | "tv";
  title: string;
  posterPath: string | null;
  backdropPath?: string | null;
  releaseDate?: string | null;
  firstAirDate?: string | null;
  overview?: string | null;
  popularity?: number | null;
  voteAverage?: number | null;
  voteCount?: number | null;
}

/**
 * Ensure every browse/search result has a local title row.
 * Inserts shell titles (`lastFetchedAt = null`) for new (tmdbId, type) pairs.
 * Returns a map keyed by `${tmdbId}-${type}` → { id, posterThumbHash }.
 */
export async function ensureBrowseTitlesExist(
  items: BrowseTitleInput[],
): Promise<Map<string, { id: string; posterThumbHash: string | null }>> {
  return ensureBrowseTitlesTransaction(items);
}
