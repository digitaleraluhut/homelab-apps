// Fail-closed audio-only content filters for Tonspur.
//
// Spotify Web API Episode objects do not expose a video/media_type flag; only Show objects expose
// `media_type` (a string such as "audio", "mixed", or "video"). To avoid video podcasts fail-closed,
// only shows with media_type === "audio" (exact match) are listed and playable, and episodes are
// only allowed when their parent show passes the same check.
//
// At playback time, the Web Playback SDK exposes `WebPlaybackTrack.media_type` ("audio" | "video")
// and `type` ("track" | "episode" | "ad"); any non-audio or non-track/episode item triggers an
// immediate pause and user-visible notice.

export function isAudioOnlyShow(show) {
  return Boolean(show && typeof show.media_type === 'string' && show.media_type === 'audio');
}

export function filterAudioShows(shows) {
  if (!Array.isArray(shows)) return [];
  return shows.filter((show) => isAudioOnlyShow(show));
}

export function isPlayableAudioEpisode(episode, parentShow) {
  if (!episode || episode.type !== 'episode') return false;
  const show = parentShow ?? episode.show;
  return isAudioOnlyShow(show);
}

export function filterAudioEpisodes(episodes, parentShow) {
  if (!Array.isArray(episodes)) return [];
  return episodes.filter((ep) => isPlayableAudioEpisode(ep, parentShow));
}

export function filterPlaylistItems(entries) {
  if (!Array.isArray(entries)) return [];
  const allowed = [];
  for (const entry of entries) {
    const media = entry?.item ?? entry?.track;
    if (!media) continue;
    if (media.type === 'track' && !media.is_local) {
      allowed.push(media);
    } else if (media.type === 'episode' && isAudioOnlyShow(media.show)) {
      allowed.push(media);
    }
  }
  return allowed;
}

export function checkPlaybackTrack(track) {
  if (!track) return { blocked: false, reason: '' };
  if (track.media_type === 'video') {
    return {
      blocked: true,
      reason: 'Video playback is blocked in Tonspur. Playback was paused automatically.',
    };
  }
  if (track.type !== 'track' && track.type !== 'episode') {
    return {
      blocked: true,
      reason: `Unsupported media type "${track.type ?? 'unknown'}" is blocked in Tonspur. Playback was paused.`,
    };
  }
  if (track.media_type && track.media_type !== 'audio') {
    return {
      blocked: true,
      reason: `Non-audio media ("${track.media_type}") is blocked in Tonspur. Playback was paused.`,
    };
  }
  return { blocked: false, reason: '' };
}
