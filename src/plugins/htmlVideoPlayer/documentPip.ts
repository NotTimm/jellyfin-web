/**
 * Document Picture-in-Picture for the HTML video player.
 *
 * The classic video Picture-in-Picture window only shows the video frames, so subtitles that are
 * drawn on top of the video (libass for ASS/SSA, libbitsub for PGS/VobSub, or the custom subtitle
 * element) are missing in it. Document Picture-in-Picture opens an always-on-top window that can
 * hold any content: the whole player container is moved into it, so those subtitles keep
 * rendering, and an overlay with the title and playback controls is added on top.
 */

import 'material-design-icons-iconfont';

import { getItemTextLines } from 'apps/legacy/features/playback/utils/itemText';
import { getBestTrickplayResolution, getTrickplayImageUrl, getTrickplayTile } from 'apps/legacy/features/playback/utils/trickplay';
import { playbackManager } from 'components/playback/playbackmanager';
import globalize from 'lib/globalize';
import { ServerConnections } from 'lib/jellyfin-apiclient';
import { getDisplayRunningTime } from 'scripts/datetime';
import { currentSettings as userSettings } from 'scripts/settings/userSettings';
import Events from 'utils/events';

import { copyStyleSheets, createAnimationFrameRouter } from './documentPipWindow';

import './documentPip.scss';

/* eslint-disable @typescript-eslint/no-explicit-any, sonarjs/redundant-type-aliases */
// TODO: Replace with proper types once the player and playback manager are typed
type Player = any;
type Item = any;
/* eslint-enable @typescript-eslint/no-explicit-any, sonarjs/redundant-type-aliases */

const DEFAULT_WIDTH = 480;
const CONTROLS_HIDE_DELAY_MS = 2500;
const SEEK_STEPS = 1000;
/** Trickplay preview width as a fraction of the window width, clamped to a pixel range. */
const TRICKPLAY_WIDTH_RATIO = 0.3;
const TRICKPLAY_MIN_WIDTH = 120;
const TRICKPLAY_MAX_WIDTH = 240;
/** Skip lengths (in seconds) that have an icon with the number in it. */
const SKIP_ICON_SECONDS = [5, 10, 30];

const animationFrameRouter = createAnimationFrameRouter(window);

function getSkipIcon(skipLengthMs: number, forward: boolean) {
    const seconds = Math.round(skipLengthMs / 1000);
    if (SKIP_ICON_SECONDS.includes(seconds)) {
        return forward ? `forward_${seconds}` : `replay_${seconds}`;
    }
    return forward ? 'fast_forward' : 'fast_rewind';
}

function setIcon(button: Element | null | undefined, icon: string) {
    const iconElem = button?.querySelector('.material-icons');
    if (iconElem) {
        iconElem.className = `material-icons ${icon}`;
    }
}

interface DocumentPipOptions {
    player: Player;
    container: HTMLElement;
    video: HTMLVideoElement;
    /** Called when the Picture-in-Picture window is resized and when the player moves between windows. */
    onLayoutChange: () => void;
    /** Called after the window is gone. */
    onClose: () => void;
}

export class DocumentPip {
    private readonly options: DocumentPipOptions;
    private pipWindow: Window | null = null;
    private overlay: HTMLElement | null = null;
    private placeholder: Comment | null = null;
    private hideControlsTimeout: number | undefined;
    private currentItemId: string | undefined;
    private restoreOnClose = true;
    /** The subtitle stream to turn back on with the subtitles button. */
    private lastSubtitleStreamIndex: number | null = null;

    constructor(options: DocumentPipOptions) {
        this.options = options;
    }

    get isOpen(): boolean {
        return !!this.pipWindow && !this.pipWindow.closed;
    }

    get window(): Window | null {
        return this.pipWindow;
    }

    async open(): Promise<void> {
        if (this.isOpen || !window.documentPictureInPicture) return;

        const { container, video } = this.options;

        const aspectRatio = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
        const pipWindow = await window.documentPictureInPicture.requestWindow({
            width: DEFAULT_WIDTH,
            height: Math.round(DEFAULT_WIDTH / aspectRatio)
        });
        this.pipWindow = pipWindow;
        this.restoreOnClose = true;

        const pipDocument = pipWindow.document;
        copyStyleSheets(document, pipDocument);
        pipDocument.body.classList.add('documentPip-body');
        pipDocument.title = document.title;

        // Leave a marker so the container goes back to the same place in the page
        this.placeholder = document.createComment('videoPlayerContainer');
        container.parentNode?.insertBefore(this.placeholder, container);

        pipDocument.body.appendChild(container);
        container.classList.add('videoPlayerContainer-documentPip');

        this.overlay = this.createOverlay(pipDocument);
        container.appendChild(this.overlay);

        animationFrameRouter.setTarget(pipWindow);

        pipWindow.addEventListener('pagehide', this.onPageHide);
        pipWindow.addEventListener('resize', this.onResize);
        pipDocument.addEventListener('keydown', this.onKeyDown);

        this.bindPlayerEvents();
        this.updateAll();
        this.showControls();

        // Let the new layout settle before the subtitle renderers measure the video
        pipWindow.requestAnimationFrame(() => this.options.onLayoutChange());

        // Moving the video element to another document can pause it
        if (video.paused && !playbackManager.paused(this.options.player)) {
            video.play().catch(err => console.warn('[DocumentPip] failed to resume playback', err));
        }
    }

    /**
     * Closes the Picture-in-Picture window.
     * @param restore Whether to move the player back into the main window.
     */
    close(restore = true): void {
        this.restoreOnClose = restore;
        if (this.isOpen) {
            // Fires pagehide, which does the cleanup
            this.pipWindow?.close();
        } else {
            this.cleanup();
        }
    }

    private readonly onPageHide = () => {
        this.cleanup();
    };

    private readonly onResize = () => {
        this.options.onLayoutChange();
    };

    private cleanup() {
        const pipWindow = this.pipWindow;
        if (!pipWindow) return;

        this.pipWindow = null;
        clearTimeout(this.hideControlsTimeout);

        pipWindow.removeEventListener('pagehide', this.onPageHide);
        pipWindow.removeEventListener('resize', this.onResize);
        pipWindow.document.removeEventListener('keydown', this.onKeyDown);
        this.unbindPlayerEvents();

        animationFrameRouter.setTarget(null);

        this.overlay?.remove();
        this.overlay = null;

        const { container, video } = this.options;
        container.classList.remove('videoPlayerContainer-documentPip');

        if (this.restoreOnClose) {
            const wasPlaying = !video.paused;

            if (this.placeholder?.parentNode) {
                this.placeholder.parentNode.replaceChild(container, this.placeholder);
            } else {
                document.body.insertBefore(container, document.body.firstChild);
            }

            if (wasPlaying && video.paused) {
                video.play().catch(err => console.warn('[DocumentPip] failed to resume playback', err));
            }
            requestAnimationFrame(() => this.options.onLayoutChange());
        }

        this.placeholder?.remove();
        this.placeholder = null;

        this.options.onClose();
    }

    private createOverlay(pipDocument: Document): HTMLElement {
        const overlay = pipDocument.createElement('div');
        overlay.classList.add('documentPipOverlay');

        const rewindIcon = getSkipIcon(userSettings.skipBackLength(undefined), false);
        const forwardIcon = getSkipIcon(userSettings.skipForwardLength(undefined), true);

        overlay.innerHTML = `
            <div class="documentPipClickArea"></div>
            <div class="documentPipHeader">
                <div class="documentPipTitle"></div>
                <div class="documentPipSubtitle"></div>
            </div>
            <div class="documentPipCenter">
                <button type="button" class="documentPipButton documentPipButton-center documentPipRewind" title="${globalize.translate('Rewind')}">
                    <span class="material-icons ${rewindIcon}" aria-hidden="true"></span>
                </button>
                <button type="button" class="documentPipButton documentPipButton-large documentPipPlayPause">
                    <span class="material-icons pause" aria-hidden="true"></span>
                </button>
                <button type="button" class="documentPipButton documentPipButton-center documentPipForward" title="${globalize.translate('FastForward')}">
                    <span class="material-icons ${forwardIcon}" aria-hidden="true"></span>
                </button>
            </div>
            <div class="documentPipFooter">
                <div class="documentPipProgress">
                    <button type="button" class="documentPipButton documentPipPrevious" title="${globalize.translate('ButtonPreviousTrack')}">
                        <span class="material-icons skip_previous" aria-hidden="true"></span>
                    </button>
                    <div class="documentPipSeekContainer">
                        <div class="documentPipPreview hide">
                            <div class="documentPipPreviewImage"></div>
                            <div class="documentPipPreviewChapter"></div>
                            <div class="documentPipPreviewTime"></div>
                        </div>
                        <input type="range" class="documentPipSeek" min="0" max="${SEEK_STEPS}" step="1" value="0" />
                    </div>
                    <button type="button" class="documentPipButton documentPipNext" title="${globalize.translate('ButtonNextTrack')}">
                        <span class="material-icons skip_next" aria-hidden="true"></span>
                    </button>
                </div>
                <div class="documentPipBottomRow">
                    <div class="documentPipTime">
                        <span class="documentPipCurrentTime"></span><span class="documentPipDurationSeparator"> / </span><span class="documentPipDuration"></span>
                    </div>
                    <div class="documentPipBottomButtons">
                        <button type="button" class="documentPipButton documentPipMute">
                            <span class="material-icons volume_up" aria-hidden="true"></span>
                        </button>
                        <button type="button" class="documentPipButton documentPipSubtitles" title="${globalize.translate('Subtitles')}">
                            <span class="material-icons closed_caption" aria-hidden="true"></span>
                        </button>
                    </div>
                </div>
            </div>
        `;

        const { player } = this.options;

        overlay.querySelector('.documentPipClickArea')?.addEventListener('click', () => playbackManager.playPause(player));
        overlay.querySelector('.documentPipRewind')?.addEventListener('click', () => playbackManager.rewind(player));
        overlay.querySelector('.documentPipPlayPause')?.addEventListener('click', () => playbackManager.playPause(player));
        overlay.querySelector('.documentPipForward')?.addEventListener('click', () => playbackManager.fastForward(player));
        overlay.querySelector('.documentPipPrevious')?.addEventListener('click', () => playbackManager.previousTrack(player));
        overlay.querySelector('.documentPipNext')?.addEventListener('click', () => playbackManager.nextTrack(player));
        overlay.querySelector('.documentPipMute')?.addEventListener('click', () => this.toggleMute());
        overlay.querySelector('.documentPipSubtitles')?.addEventListener('click', () => this.toggleSubtitles());

        const seek = overlay.querySelector<HTMLInputElement>('.documentPipSeek');
        if (seek) {
            seek.addEventListener('input', () => {
                seek.dataset.dragging = 'true';
                this.showPreview(parseInt(seek.value, 10) / SEEK_STEPS);
            });
            seek.addEventListener('pointermove', e => {
                const rect = seek.getBoundingClientRect();
                if (seek.dataset.dragging || !rect.width) return;
                this.showPreview(Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1));
            });
            seek.addEventListener('pointerleave', () => {
                if (!seek.dataset.dragging) this.hidePreview();
            });
            seek.addEventListener('change', () => {
                delete seek.dataset.dragging;
                this.hidePreview();

                const duration = playbackManager.duration(player);
                if (duration) {
                    playbackManager.seek(Math.round(duration * parseInt(seek.value, 10) / SEEK_STEPS), player);
                }
            });
        }

        overlay.addEventListener('pointermove', this.showControls);
        overlay.addEventListener('pointerleave', this.hideControls);

        return overlay;
    }

    private readonly showControls = () => {
        if (!this.overlay) return;
        this.overlay.classList.add('documentPipOverlay-visible');

        clearTimeout(this.hideControlsTimeout);
        this.hideControlsTimeout = window.setTimeout(this.hideControls, CONTROLS_HIDE_DELAY_MS);
    };

    private readonly hideControls = () => {
        clearTimeout(this.hideControlsTimeout);
        // Keep the controls visible while paused, like the full player
        if (!this.overlay || playbackManager.paused(this.options.player)) return;
        this.overlay.classList.remove('documentPipOverlay-visible');
    };

    private readonly onKeyDown = (e: KeyboardEvent) => {
        if (e.ctrlKey || e.altKey || e.metaKey) return;

        const { player } = this.options;
        switch (e.key) {
            case ' ':
            case 'k':
            case 'MediaPlayPause':
                playbackManager.playPause(player);
                break;
            case 'ArrowLeft':
            case 'j':
                playbackManager.rewind(player);
                break;
            case 'ArrowRight':
            case 'l':
                playbackManager.fastForward(player);
                break;
            case 'N':
            case 'MediaTrackNext':
                playbackManager.nextTrack(player);
                break;
            case 'P':
            case 'MediaTrackPrevious':
                playbackManager.previousTrack(player);
                break;
            case 'm':
                this.toggleMute();
                break;
            case 'c':
                this.toggleSubtitles();
                break;
            default:
                return;
        }

        e.preventDefault();
        this.showControls();
    };

    private bindPlayerEvents() {
        const { player } = this.options;
        Events.on(player, 'timeupdate', this.onTimeUpdate);
        Events.on(player, 'pause', this.onPlayStateChange);
        Events.on(player, 'unpause', this.onPlayStateChange);
        Events.on(player, 'playing', this.onPlaying);
        Events.on(player, 'volumechange', this.onVolumeChange);
    }

    private unbindPlayerEvents() {
        const { player } = this.options;
        Events.off(player, 'timeupdate', this.onTimeUpdate);
        Events.off(player, 'pause', this.onPlayStateChange);
        Events.off(player, 'unpause', this.onPlayStateChange);
        Events.off(player, 'playing', this.onPlaying);
        Events.off(player, 'volumechange', this.onVolumeChange);
    }

    private readonly onTimeUpdate = () => {
        if (playbackManager.currentItem(this.options.player)?.Id !== this.currentItemId) {
            this.updateTitle();
        }
        this.updateProgress();
        // Subtitles can also be changed from the player in the main window
        this.updateSubtitleState();
    };

    private readonly onPlayStateChange = () => {
        this.updatePlayState();
        this.showControls();
    };

    private readonly onPlaying = () => {
        this.updateAll();
    };

    private readonly onVolumeChange = () => {
        this.updateVolumeState();
    };

    private updateAll() {
        this.updateTitle();
        this.updatePlayState();
        this.updateProgress();
        this.updateVolumeState();
        this.updateSubtitleState();
    }

    private updateTitle() {
        const overlay = this.overlay;
        if (!overlay) return;

        const { player } = this.options;
        const item = playbackManager.currentItem(player);
        this.currentItemId = item?.Id;

        const [title = '', subtitle = ''] = getItemTextLines(item) || [];
        const titleElem = overlay.querySelector('.documentPipTitle');
        const subtitleElem = overlay.querySelector('.documentPipSubtitle');
        if (titleElem) titleElem.textContent = title;
        if (subtitleElem) subtitleElem.textContent = subtitle;

        if (this.pipWindow) {
            this.pipWindow.document.title = [title, subtitle].filter(Boolean).join(' - ') || document.title;
        }

        playbackManager.getPlaylist(player).then((playlist: Item[] = []) => {
            if (overlay !== this.overlay) return;

            const index = playbackManager.getCurrentPlaylistIndex(player);
            overlay.querySelector('.documentPipPrevious')?.classList.toggle('hide', index <= 0);
            overlay.querySelector('.documentPipNext')?.classList.toggle('hide', index < 0 || index >= playlist.length - 1);
        }).catch((err: unknown) => console.warn('[DocumentPip] failed to get playlist', err));
    }

    private updatePlayState() {
        const overlay = this.overlay;
        if (!overlay) return;

        const paused = !!playbackManager.paused(this.options.player);
        const button = overlay.querySelector('.documentPipPlayPause');
        setIcon(button, paused ? 'play_arrow' : 'pause');
        button?.setAttribute('title', globalize.translate(paused ? 'Play' : 'ButtonPause'));
        overlay.classList.toggle('documentPipOverlay-paused', paused);
    }

    private updateProgress() {
        const overlay = this.overlay;
        if (!overlay) return;

        const { player } = this.options;
        const ticks = playbackManager.getCurrentTicks(player) || 0;
        const duration = playbackManager.duration(player) || 0;

        const seek = overlay.querySelector<HTMLInputElement>('.documentPipSeek');
        if (seek && !seek.dataset.dragging) {
            seek.value = duration ? String(Math.round(ticks / duration * SEEK_STEPS)) : '0';
            seek.disabled = !duration;
        }

        const currentTimeElem = overlay.querySelector('.documentPipCurrentTime');
        const durationElem = overlay.querySelector('.documentPipDuration');
        if (currentTimeElem) currentTimeElem.textContent = getDisplayRunningTime(ticks);
        if (durationElem) durationElem.textContent = duration ? getDisplayRunningTime(duration) : '';
        overlay.querySelector('.documentPipDurationSeparator')?.classList.toggle('hide', !duration);
    }

    private toggleMute() {
        playbackManager.toggleMute(undefined, this.options.player);
        this.updateVolumeState();
    }

    private updateVolumeState() {
        const button = this.overlay?.querySelector('.documentPipMute');
        if (!button) return;

        const muted = playbackManager.isMuted(this.options.player);
        setIcon(button, muted ? 'volume_off' : 'volume_up');
        button.setAttribute('title', globalize.translate(muted ? 'Unmute' : 'Mute'));
    }

    private getSubtitleStreamIndex(): number {
        try {
            return playbackManager.getSubtitleStreamIndex(this.options.player) ?? -1;
        } catch (err) {
            console.warn('[DocumentPip] failed to get the subtitle stream index', err);
            return -1;
        }
    }

    /**
     * Turns subtitles off, or back on with the last used (or the default) subtitle track.
     */
    private toggleSubtitles() {
        const { player } = this.options;
        const tracks: Item[] = playbackManager.subtitleTracks(player) || [];
        if (!tracks.length) return;

        const currentIndex = this.getSubtitleStreamIndex();
        if (currentIndex === -1) {
            const track = tracks.find(t => t.Index === this.lastSubtitleStreamIndex)
                || tracks.find(t => t.IsDefault)
                || tracks[0];
            playbackManager.setSubtitleStreamIndex(track.Index, player);
        } else {
            this.lastSubtitleStreamIndex = currentIndex;
            playbackManager.setSubtitleStreamIndex(-1, player);
        }

        // The stream change is applied asynchronously
        setTimeout(() => this.updateSubtitleState(), 0);
        this.showControls();
    }

    private updateSubtitleState() {
        const button = this.overlay?.querySelector('.documentPipSubtitles');
        if (!button) return;

        const tracks = playbackManager.subtitleTracks(this.options.player) || [];
        button.classList.toggle('hide', !tracks.length);

        const enabled = this.getSubtitleStreamIndex() !== -1;
        setIcon(button, enabled ? 'closed_caption' : 'closed_caption_disabled');
        button.setAttribute('aria-pressed', String(enabled));
    }

    /**
     * Shows the seek preview (trickplay thumbnail, chapter and time) above the seek bar.
     * @param fraction The position on the seek bar, from 0 to 1.
     */
    private showPreview(fraction: number) {
        const overlay = this.overlay;
        const pipWindow = this.pipWindow;
        if (!overlay || !pipWindow) return;

        const preview = overlay.querySelector<HTMLElement>('.documentPipPreview');
        const seek = overlay.querySelector<HTMLElement>('.documentPipSeek');
        const image = overlay.querySelector<HTMLElement>('.documentPipPreviewImage');
        const chapterElem = overlay.querySelector('.documentPipPreviewChapter');
        const timeElem = overlay.querySelector('.documentPipPreviewTime');
        if (!preview || !seek || !image || !chapterElem || !timeElem) return;

        const { player } = this.options;
        const duration = playbackManager.duration(player);
        if (!duration) return;

        const positionTicks = Math.round(duration * fraction);
        const item = playbackManager.currentItem(player);

        this.updatePreviewImage(image, item, positionTicks);

        let chapterName = '';
        for (const chapter of item?.Chapters || []) {
            if (positionTicks < chapter.StartPositionTicks) break;
            chapterName = chapter.Name || '';
        }
        chapterElem.textContent = chapterName;
        chapterElem.classList.toggle('hide', !chapterName);
        timeElem.textContent = getDisplayRunningTime(positionTicks);

        // Center the preview over the position, but keep it inside the window
        preview.classList.remove('hide');
        const seekRect = seek.getBoundingClientRect();
        const previewWidth = preview.offsetWidth;
        const margin = 4;
        const left = Math.min(
            Math.max(seekRect.left + seekRect.width * fraction - previewWidth / 2, margin),
            pipWindow.innerWidth - previewWidth - margin
        );
        preview.style.left = `${left - seekRect.left}px`;

        this.showControls();
    }

    private updatePreviewImage(image: HTMLElement, item: Item, positionTicks: number) {
        const pipWindow = this.pipWindow;
        const mediaSourceId = playbackManager.currentMediaSource(this.options.player)?.Id;
        if (!pipWindow || !item || !mediaSourceId) {
            image.classList.add('hide');
            return;
        }

        const displayWidth = Math.round(Math.min(
            Math.max(pipWindow.innerWidth * TRICKPLAY_WIDTH_RATIO, TRICKPLAY_MIN_WIDTH),
            TRICKPLAY_MAX_WIDTH
        ));
        const info = getBestTrickplayResolution(item.Trickplay?.[mediaSourceId], displayWidth * pipWindow.devicePixelRatio);
        const tile = info && getTrickplayTile(info, positionTicks);
        if (!info?.Width || !info.Height || !info.TileWidth || !info.TileHeight || !tile) {
            image.classList.add('hide');
            return;
        }

        const api = ServerConnections.getApi(item.ServerId);
        if (!api) {
            image.classList.add('hide');
            return;
        }

        const scale = displayWidth / info.Width;
        const imgSrc = getTrickplayImageUrl(api, item.Id, mediaSourceId, info.Width, tile.index);

        image.style.width = `${displayWidth}px`;
        image.style.height = `${Math.round(info.Height * scale)}px`;
        image.style.backgroundImage = `url('${imgSrc}')`;
        image.style.backgroundSize = `${info.TileWidth * info.Width * scale}px ${info.TileHeight * info.Height * scale}px`;
        image.style.backgroundPosition = `${-tile.column * info.Width * scale}px ${-tile.row * info.Height * scale}px`;
        image.classList.remove('hide');
    }

    private hidePreview() {
        this.overlay?.querySelector('.documentPipPreview')?.classList.add('hide');
    }
}
