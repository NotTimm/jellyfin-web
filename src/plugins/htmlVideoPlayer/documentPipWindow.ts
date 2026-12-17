/**
 * Helpers for preparing a Document Picture-in-Picture window for the video player.
 */

interface DocumentPictureInPictureOptions {
    width?: number;
    height?: number;
    disallowReturnToOpener?: boolean;
    preferInitialWindowPlacement?: boolean;
}

interface DocumentPictureInPicture extends EventTarget {
    readonly window: Window | null;
    requestWindow(options?: DocumentPictureInPictureOptions): Promise<Window>;
}

declare global {
    interface Window {
        documentPictureInPicture?: DocumentPictureInPicture;
    }
}

/**
 * Whether the browser supports Document Picture-in-Picture.
 * The API is only available in secure contexts (HTTPS or localhost).
 */
export function isDocumentPipSupported(): boolean {
    return typeof window.documentPictureInPicture?.requestWindow === 'function';
}

/**
 * Copies the style sheets of a document into a Picture-in-Picture document.
 * Style sheets loaded from a URL are linked, so relative URLs in them (fonts, images) keep working.
 * @param source The document to copy the style sheets from.
 * @param target The Picture-in-Picture document.
 */
export function copyStyleSheets(source: Document, target: Document) {
    for (const styleSheet of Array.from(source.styleSheets)) {
        if (styleSheet.href) {
            const link = target.createElement('link');
            link.rel = 'stylesheet';
            link.media = styleSheet.media.mediaText;
            link.href = styleSheet.href;
            target.head.appendChild(link);
            continue;
        }

        try {
            const style = target.createElement('style');
            style.textContent = Array.from(styleSheet.cssRules).map(rule => rule.cssText).join('\n');
            target.head.appendChild(style);
        } catch (err) {
            console.warn('[DocumentPip] failed to copy style sheet', err);
        }
    }
}

interface PendingFrame {
    callback: FrameRequestCallback;
    win: Window;
    handle: number;
}

/**
 * Routes `requestAnimationFrame` callbacks of a window to another window.
 *
 * The libass subtitle renderer draws from the main window's `requestAnimationFrame` callbacks,
 * which browsers stop running while the tab is in the background. With the video in a
 * Picture-in-Picture window, that would freeze the subtitles as soon as the user switches tabs.
 * While a target window is set, new callbacks are scheduled on the target instead, and when the
 * target changes, pending callbacks move to the new one so render loops keep running.
 * @param win The window whose `requestAnimationFrame` and `cancelAnimationFrame` are replaced.
 */
export function createAnimationFrameRouter(win: Window) {
    const nativeRequest = win.requestAnimationFrame.bind(win);
    const nativeCancel = win.cancelAnimationFrame.bind(win);

    // Start far above native handles, so handles from before the router was installed never collide
    let nextId = 0x40000000;
    let target: Window | null = null;
    let installed = false;
    const pending = new Map<number, PendingFrame>();

    const getTargetWindow = () => (target && !target.closed ? target : win);

    function schedule(id: number, callback: FrameRequestCallback) {
        const targetWindow = getTargetWindow();
        const request = targetWindow === win ? nativeRequest : targetWindow.requestAnimationFrame.bind(targetWindow);
        const handle = request(time => {
            pending.delete(id);
            callback(time);
        });
        pending.set(id, { callback, win: targetWindow, handle });
    }

    function install() {
        if (installed) return;
        installed = true;

        win.requestAnimationFrame = (callback: FrameRequestCallback) => {
            const id = nextId++;
            schedule(id, callback);
            return id;
        };

        win.cancelAnimationFrame = (id: number) => {
            const frame = pending.get(id);
            if (!frame) {
                nativeCancel(id);
                return;
            }

            pending.delete(id);
            if (!frame.win.closed) {
                frame.win.cancelAnimationFrame(frame.handle);
            }
        };
    }

    /**
     * Sets the window to run animation frame callbacks in.
     * @param targetWindow The Picture-in-Picture window, or null to use the original window.
     */
    function setTarget(targetWindow: Window | null) {
        install();
        target = targetWindow;

        const desired = getTargetWindow();
        for (const [id, frame] of Array.from(pending.entries())) {
            if (frame.win === desired) continue;

            if (!frame.win.closed) {
                frame.win.cancelAnimationFrame(frame.handle);
            }
            schedule(id, frame.callback);
        }
    }

    return { setTarget };
}
