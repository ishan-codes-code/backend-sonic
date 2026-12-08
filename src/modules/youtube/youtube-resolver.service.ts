import {
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  HttpException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { lastValueFrom } from 'rxjs';
import { normalizeString } from '../../shared/utils/string.utils';
import { YtMusicService } from '../../services/ytmusic.service';
import type { YtmSongCandidate } from '../../services/ytmusic.service';
import { YoutubeScorerService } from './youtube-scorer.service';
import { scoreCandidates, splitExpectedArtists } from './ytm-candidate-scorer';
import type { YtmCandidateScore } from './ytm-candidate-scorer';
import {
  YoutubeSearchResponse,
  ResolvedYoutubeSong,
  ResolveFromTrackAndArtistOpts,
} from './youtube.types';

@Injectable()
export class YoutubeResolverService {
  private readonly logger = new Logger(YoutubeResolverService.name);

  // 🛡️ Deduplication: Store in-flight promises to prevent multiple calls for same song
  private resolvingRequests = new Map<string, Promise<ResolvedYoutubeSong>>();

  // 🔒 Quota state: if true, we stick to the backup key
  private useBackup = false;
  private lastQuotaReset = Date.now();

  constructor(
    private readonly httpService: HttpService,
    private readonly scorer: YoutubeScorerService,
    private readonly configService: ConfigService,
    private readonly ytMusicService: YtMusicService,
  ) { }

  // ─── API Key Management ──────────────────────────────────────────────────────

  private getApiKey(): string {
    const isDev = this.configService.get<string>('NODE_ENV') === 'development';
    const devKey = this.configService.get<string>('YOUTUBE_API_KEY_DEV');
    if (isDev && devKey) {
      return devKey;
    }

    const twentyFourHours = 24 * 60 * 60 * 1000;
    if (this.useBackup && Date.now() - this.lastQuotaReset > twentyFourHours) {
      this.logger.log('Resetting YouTube API key to primary (24h passed)');
      this.useBackup = false;
    }

    const backupKey = this.configService.get<string>('YOUTUBE_API_KEY_BACKUP');
    if (this.useBackup && backupKey) {
      this.logger.warn('Using BACKUP API key (Quota exceeded fallback active)');
      return backupKey;
    }

    return (
      this.configService.get<string>('YOUTUBE_API_KEY_PROD') ||
      this.configService.get<string>('YOUTUBE_API_KEY') ||
      ''
    );
  }

  private isQuotaError(error: any): boolean {
    const reason = error?.response?.data?.error?.errors?.[0]?.reason;
    return reason === 'quotaExceeded' || reason === 'dailyLimitExceeded';
  }

  public isQuotaExhausted(): boolean {
    if (!this.useBackup) return false;
    const twentyFourHours = 24 * 60 * 60 * 1000;
    return Date.now() - this.lastQuotaReset < twentyFourHours;
  }

  // ─── Public Resolution ───────────────────────────────────────────────────────

  async resolveFromTrackAndArtist(
    trackName: string,
    artistName: string,
    opts?: ResolveFromTrackAndArtistOpts,
  ): Promise<ResolvedYoutubeSong> {
    const cacheKey = `${trackName}:${artistName}`.toLowerCase().trim();

    if (this.resolvingRequests.has(cacheKey)) {
      this.logger.log(`Deduplicating in-flight request for: ${cacheKey}`);
      return this.resolvingRequests.get(cacheKey)!;
    }

    const resolutionPromise = (async () => {
      try {
        return await this.performResolution(trackName, artistName, opts);
      } finally {
        this.resolvingRequests.delete(cacheKey);
      }
    })();

    this.resolvingRequests.set(cacheKey, resolutionPromise);
    return resolutionPromise;
  }

  // ─── Internal Resolution ─────────────────────────────────────────────────────

  private async performResolution(
    trackName: string,
    artistName: string,
    opts?: ResolveFromTrackAndArtistOpts,
  ): Promise<ResolvedYoutubeSong> {
    const normalizedTrackName = normalizeString(trackName);
    const normalizedArtistName = normalizeString(artistName);
    const excludeIds = opts?.excludeYoutubeIds ?? new Set<string>();

    // ── Pass 1+2: YouTube Music search ──────────────────────────────────────────
    const ytmResult = await this.resolveViaYtm(
      trackName,
      artistName,
      normalizedTrackName,
      normalizedArtistName,
      opts,
      excludeIds,
    );
    if (ytmResult) return ytmResult;

    // ── Pass 3: YouTube Data API fallback (last resort) ─────────────────────────
    if (!this.getApiKey()) {
      throw new HttpException(
        'No playable YouTube match found for this song',
        HttpStatus.NOT_FOUND,
      );
    }

    try {
      return await this.fetchWithRetry(
        trackName,
        artistName,
        normalizedTrackName,
        normalizedArtistName,
        excludeIds,
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;

      if (this.isQuotaError(error)) {
        this.logger.error('CRITICAL: All YouTube API Quotas exhausted!');
        throw new HttpException(
          'Music resolution service is currently at capacity. Please try again tomorrow.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      this.logger.error('YouTube resolution failed', error);
      throw new InternalServerErrorException(
        'Failed to resolve YouTube video for playback',
      );
    }
  }

  private async resolveViaYtm(
    trackName: string,
    artistName: string,
    normalizedTrackName: string,
    normalizedArtistName: string,
    opts: ResolveFromTrackAndArtistOpts | undefined,
    excludeIds: Set<string>,
  ): Promise<ResolvedYoutubeSong | null> {
    const artists = splitExpectedArtists(artistName);
    const primaryArtist = artists[0] ?? artistName.trim();
    const expected = {
      track: trackName,
      artists,
      album: opts?.albumName,
      durationSec: opts?.expectedDurationSec,
    };

    const queries = [`${trackName} ${primaryArtist}`.trim()];
    const allArtists = artistName.trim();
    if (
      allArtists &&
      allArtists.toLowerCase() !== primaryArtist.toLowerCase()
    ) {
      queries.push(`${trackName} ${allArtists}`.trim());
    }

    for (const query of queries) {
      let candidates: YtmSongCandidate[];
      try {
        candidates = await this.ytMusicService.searchSongs(query);
      } catch (error) {
        this.logger.warn(
          `YTM search failed for "${query}": ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }

      const { best, scored } = scoreCandidates(
        expected,
        candidates,
        excludeIds,
      );
      this.logYtmCandidates(query, scored);
      if (!best) continue;

      const bestScore = scored.find(
        (entry) => entry.candidate.videoId === best.videoId,
      );
      this.logger.log(
        `YTM match for "${trackName} - ${artistName}": ${best.videoId} ` +
          `(score ${bestScore?.score.toFixed(1) ?? '?'}, ytm_search)`,
      );
      return {
        youtubeId: best.videoId,
        youtubeTitle: best.title.trim(),
        normalizedTrackName,
        normalizedArtistName,
        duration: best.durationSec ?? undefined,
        albumName: best.album ?? undefined,
        matchSource: 'ytm_search',
      };
    }

    return null;
  }

  private logYtmCandidates(query: string, scored: YtmCandidateScore[]): void {
    for (const entry of scored) {
      const candidate = entry.candidate;
      this.logger.debug(
        `YTM candidate for "${query}" [rank ${entry.rank}] "${candidate.title}" — ` +
          `${candidate.artists.join(', ')} | album=${candidate.album ?? '?'} ` +
          `dur=${candidate.durationSec ?? '?'} id=${candidate.videoId} ` +
          `score=${entry.score.toFixed(1)} ` +
          `(title=${entry.titleScore.toFixed(1)} artist=${entry.artistScore.toFixed(1)} ` +
          `album=${entry.albumScore.toFixed(1)} dur=${entry.durationScore} ` +
          `rank=+${entry.rankBonus} pen=${entry.penalty})` +
          (entry.accepted ? '' : ` REJECTED:${entry.rejectReason ?? 'score'}`),
      );
    }
  }

  private async fetchWithRetry(
    trackName: string,
    artistName: string,
    normalizedTrackName: string,
    normalizedArtistName: string,
    excludeIds: Set<string>,
  ): Promise<ResolvedYoutubeSong> {
    const currentKey = this.getApiKey();

    const makeRequest = async (key: string, query: string) =>
      lastValueFrom(
        this.httpService.get<YoutubeSearchResponse>(
          'https://www.googleapis.com/youtube/v3/search',
          {
            params: {
              key,
              part: 'snippet',
              type: 'video',
              maxResults: 10,
              videoCategoryId: 10,
              q: query,
              regionCode: 'IN',
            },
            timeout: 6000,
          },
        ),
      );

    const runWithKey = async (key: string): Promise<ResolvedYoutubeSong> => {
      // Pass 1 — "official" biased query to prefer actual videos
      const r1 = await makeRequest(
        key,
        `${trackName} ${artistName} official`,
      );
      const result1 = this.processYoutubeResponse(
        r1.data,
        normalizedTrackName,
        normalizedArtistName,
        false,
        trackName,
        excludeIds,
      );
      if (result1) return result1;

      // Pass 2 — broader query fallback
      this.logger.warn(
        `Pass 1 returned no usable results for "${trackName} - ${artistName}", trying Pass 2`,
      );
      const r2 = await makeRequest(key, `${trackName} ${artistName}`);
      const result2 = this.processYoutubeResponse(
        r2.data,
        normalizedTrackName,
        normalizedArtistName,
        true,
        trackName,
        excludeIds,
      );
      return result2!;
    };

    try {
      return await runWithKey(currentKey);
    } catch (error) {
      if (this.isQuotaError(error) && !this.useBackup) {
        this.logger.warn(
          'Primary YouTube Quota hit! Attempting fallback to BACKUP key.',
        );
        this.useBackup = true;
        this.lastQuotaReset = Date.now();
        const backupKey = this.configService.get<string>(
          'YOUTUBE_API_KEY_BACKUP',
        );
        if (backupKey) {
          return runWithKey(backupKey);
        }
      }
      throw error;
    }
  }

  // ─── Response Processing ──────────────────────────────────────────────────────

  private processYoutubeResponse(
    data: YoutubeSearchResponse,
    normalizedTrackName: string,
    normalizedArtistName: string,
    throwOnEmpty: boolean,
    requestedTitle: string,
    excludeIds: Set<string>,
  ): ResolvedYoutubeSong | null {
    const rawItems = (data.items ?? []).filter(
      (item) => item.id?.videoId && item.snippet?.title,
    );

    // Filter out previously mismatched ids and hard-rejected items
    const keptItems = rawItems.filter(
      (item) => !excludeIds.has(item.id!.videoId!),
    );
    const items = keptItems.filter(
      (item) =>
        !this.scorer.isHardRejected(item.snippet!.title!, requestedTitle),
    );

    const excludedCount = rawItems.length - keptItems.length;
    const rejectedCount = keptItems.length - items.length;
    if (excludedCount > 0 || rejectedCount > 0) {
      this.logger.debug(
        `Filtered ${excludedCount} excluded + ${rejectedCount} hard-rejected ` +
          `of ${rawItems.length} video(s) for "${normalizedTrackName}"`,
      );
    }

    if (items.length === 0) {
      if (throwOnEmpty) {
        throw new HttpException(
          'No playable YouTube match found for this song',
          HttpStatus.NOT_FOUND,
        );
      }
      return null;
    }

    // Score and pick the best
    const scored = items
      .map((item) => ({
        item,
        score: this.scorer.scoreVideo(item, normalizedArtistName, normalizedTrackName),
      }))
      .sort((a, b) => b.score - a.score);

    this.logger.debug(
      `YouTube candidates for "${normalizedTrackName}":\n` +
      scored
        .map(
          ({ item, score }) =>
            `  [${score}] "${item.snippet?.title}" — ${item.snippet?.channelTitle}`,
        )
        .join('\n'),
    );

    // A best score below 0 means every candidate looks wrong: refuse to guess.
    if (scored[0].score < 0) {
      if (throwOnEmpty) {
        throw new HttpException(
          'No playable YouTube match found for this song',
          HttpStatus.NOT_FOUND,
        );
      }
      return null;
    }

    const best = scored[0].item;

    if (!best.id?.videoId || !best.snippet?.title) {
      if (throwOnEmpty) {
        throw new HttpException(
          'No playable YouTube match found for this song',
          HttpStatus.NOT_FOUND,
        );
      }
      return null;
    }

    this.logger.log(
      `Data API match for "${normalizedTrackName}": ${best.id.videoId} ` +
        `(score ${scored[0].score}, data_api)`,
    );

    return {
      youtubeId: best.id.videoId,
      youtubeTitle: best.snippet.title.trim(),
      normalizedTrackName,
      normalizedArtistName,
      matchSource: 'data_api',
    };
  }
}
