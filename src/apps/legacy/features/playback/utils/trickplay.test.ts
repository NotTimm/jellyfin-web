import type { Api } from '@jellyfin/sdk';
import type { TrickplayInfoDto } from '@jellyfin/sdk/lib/generated-client/models/trickplay-info-dto';
import { describe, expect, it } from 'vitest';

import { TICKS_PER_SECOND } from 'constants/time';

import { getBestTrickplayResolution, getTrickplayImageUrl, getTrickplayTile } from './trickplay';

const getInfo = (width: number): TrickplayInfoDto => ({
    Width: width,
    Height: width * 9 / 16,
    TileWidth: 10,
    TileHeight: 10,
    Interval: 10_000
});

describe('getBestTrickplayResolution', () => {
    it('Should return undefined without resolutions', () => {
        expect(getBestTrickplayResolution(undefined, 320)).toBeUndefined();
        expect(getBestTrickplayResolution(null, 320)).toBeUndefined();
        expect(getBestTrickplayResolution({}, 320)).toBeUndefined();
    });

    it('Should return the widest resolution that fits', () => {
        const resolutions = { 640: getInfo(640), 160: getInfo(160), 320: getInfo(320) };
        expect(getBestTrickplayResolution(resolutions, 400)?.Width).toBe(320);
        expect(getBestTrickplayResolution(resolutions, 320)?.Width).toBe(320);
        expect(getBestTrickplayResolution(resolutions, 1000)?.Width).toBe(640);
    });

    it('Should return the narrowest resolution when none fits', () => {
        const resolutions = { 640: getInfo(640), 320: getInfo(320) };
        expect(getBestTrickplayResolution(resolutions, 100)?.Width).toBe(320);
    });

    it('Should ignore resolutions without a width', () => {
        const resolutions = { 0: { ...getInfo(0), Width: undefined }, 320: getInfo(320) };
        expect(getBestTrickplayResolution(resolutions, 1000)?.Width).toBe(320);
    });
});

describe('getTrickplayTile', () => {
    it('Should return the first thumbnail at the start', () => {
        expect(getTrickplayTile(getInfo(320), 0)).toEqual({ index: 0, column: 0, row: 0 });
    });

    it('Should return the thumbnail position within the tile image', () => {
        // 125s with a 10s interval is the 13th thumbnail (index 12)
        expect(getTrickplayTile(getInfo(320), 125 * TICKS_PER_SECOND)).toEqual({ index: 0, column: 2, row: 1 });
    });

    it('Should move to the next tile image after a full grid', () => {
        // 10x10 thumbnails per image, so thumbnail 103 is the 4th one in the second image
        expect(getTrickplayTile(getInfo(320), 1030 * TICKS_PER_SECOND)).toEqual({ index: 1, column: 3, row: 0 });
    });

    it('Should return undefined for incomplete trickplay info', () => {
        expect(getTrickplayTile({ ...getInfo(320), Interval: 0 }, 0)).toBeUndefined();
        expect(getTrickplayTile({ ...getInfo(320), TileWidth: undefined }, 0)).toBeUndefined();
    });
});

describe('getTrickplayImageUrl', () => {
    it('Should build the tile image URL', () => {
        const api = {
            accessToken: 'token',
            getUri: (url: string, params: Record<string, string>) => `https://server/${url}?${new URLSearchParams(params).toString()}`
        } as unknown as Api;

        expect(getTrickplayImageUrl(api, 'item', 'source', 320, 2))
            .toBe('https://server/Videos/item/Trickplay/320/2.jpg?ApiKey=token&MediaSourceId=source');
    });
});
