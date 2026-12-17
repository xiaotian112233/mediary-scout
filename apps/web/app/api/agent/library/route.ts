import { connection, NextResponse, type NextRequest } from "next/server";
import {
  isMovieUnreleased,
  movieDaysSinceRelease,
  MOVIE_PATROL_DELAY_DAYS,
} from "@media-track/workflow";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

export async function GET(request: NextRequest) {
  await connection();
  const denied = await agentApiGuard(request);
  if (denied) {
    return denied;
  }
  const accountId = await getOwnerAccountId();
  const storageId = new URL(request.url).searchParams.get("storageId");
  const scope = { accountId, connectedStorageId: storageId || null };

  const states = await getWorkflowRepository().listTrackedSeasonStates(
    storageId ? scope : accountId,
  );
  const nowIso = new Date().toISOString();

  const items = states.map((state) => {
    const airedMissing = state.episodes.filter(
      (episode) => episode.airStatus === "aired" && !episode.obtained,
    );
    const obtainedCount = state.episodes.filter((episode) => episode.obtained).length;
    let effectiveStatus: string = state.season.status;
    if (
      state.title.type === "movie" &&
      obtainedCount === 0 &&
      (state.season.status === "completed" || airedMissing.length > 0)
    ) {
      if (isMovieUnreleased(state.title.releaseDate, nowIso)) {
        effectiveStatus = "pending_release";
      } else {
        const daysSinceRelease = movieDaysSinceRelease(state.title.releaseDate, nowIso);
        effectiveStatus =
          daysSinceRelease !== null && daysSinceRelease < MOVIE_PATROL_DELAY_DAYS
            ? "cooldown"
            : "active";
      }
    }
    return {
      title: state.title.title,
      tmdbId: state.title.tmdbId,
      type: state.title.type,
      year: state.title.year,
      seasonNumber: state.season.seasonNumber,
      status: effectiveStatus,
      rawSeasonStatus: state.season.status,
      totalEpisodes: state.season.totalEpisodes,
      obtainedCount,
      missingAired: airedMissing.map((episode) => episode.episodeCode),
      connectedStorageId: state.connectedStorageId ?? null,
    };
  });

  return NextResponse.json({ count: items.length, items });
}
