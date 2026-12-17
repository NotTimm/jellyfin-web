import type { Api } from '@jellyfin/sdk';
import type { TrickplayInfoDto } from '@jellyfin/sdk/lib/generated-client/models/trickplay-info-dto';

import { TICKS_PER_MILLISECOND } from 'constants/time';

/** The position of a trickplay thumbnail within its tile image. */
export interface TrickplayTile {
    /** The index of the tile image that contains the thumbnail. */
    index: number;
    /** The column of the thumbnail within the tile image. */
    column: number;
    /** The row of the thumbnail within the tile image. */
    row: number;
}

/**
 * Picks the trickplay resolution to use for previews.
 * @param resolutions The trickplay resolutions of a media source, keyed by width.
 * @param maxWidth The preferred maximum width in pixels.
 * @returns The widest resolution that is not wider than `maxWidth`, or the narrowest one if all are wider.
 */
export function getBestTrickplayResolution(
    resolutions: Record<string, TrickplayInfoDto> | null | undefined,
    maxWidth: number
): TrickplayInfoDto | undefined {
    if (!resolutions) return;

    let best: TrickplayInfoDto | undefined;
    for (const info of Object.values(resolutions)) {
        if (!info.Width) continue;

        if (!best?.Width
            // Objects are not guaranteed to be sorted, so the first width might be > maxWidth
            || (info.Width < best.Width && best.Width > maxWidth)
            || (info.Width > best.Width && info.Width <= maxWidth)) {
            best = info;
        }
    }

    return best;
}

/**
 * Gets the position of the trickplay thumbnail for a playback position.
 * @param info The trickplay resolution.
 * @param positionTicks The playback position in ticks.
 * @returns The tile position, or undefined if the trickplay info is incomplete.
 */
export function getTrickplayTile(info: TrickplayInfoDto, positionTicks: number): TrickplayTile | undefined {
    if (!info.Interval || !info.TileWidth || !info.TileHeight) return;

    const currentTile = Math.floor((positionTicks / TICKS_PER_MILLISECOND) / info.Interval);
    const tileSize = info.TileWidth * info.TileHeight;
    const tileOffset = currentTile % tileSize;

    return {
        index: Math.floor(currentTile / tileSize),
        column: tileOffset % info.TileWidth,
        row: Math.floor(tileOffset / info.TileWidth)
    };
}

/**
 * Gets the URL of a trickplay tile image.
 * @param api The API instance of the item's server.
 * @param itemId The item id.
 * @param mediaSourceId The media source id.
 * @param width The width of the trickplay resolution.
 * @param index The index of the tile image.
 * @returns The image URL.
 */
export function getTrickplayImageUrl(api: Api, itemId: string, mediaSourceId: string, width: number, index: number) {
    // TODO: Support for this should be added to the SDK
    return api.getUri(`Videos/${itemId}/Trickplay/${width}/${index}.jpg`, {
        ApiKey: api.accessToken,
        MediaSourceId: mediaSourceId
    });
}
