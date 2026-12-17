import { describe, expect, it, vi } from 'vitest';

import { copyStyleSheets, createAnimationFrameRouter } from './documentPipWindow';

/** A minimal window with a manually driven animation frame queue. */
class FakeWindow {
    closed = false;
    private nextHandle = 1;
    private readonly callbacks = new Map<number, FrameRequestCallback>();

    requestAnimationFrame = (callback: FrameRequestCallback) => {
        const handle = this.nextHandle++;
        this.callbacks.set(handle, callback);
        return handle;
    };

    cancelAnimationFrame = (handle: number) => {
        this.callbacks.delete(handle);
    };

    get pendingCount() {
        return this.callbacks.size;
    }

    /** Runs the queued callbacks, like a rendered frame. */
    runFrame(time = 0) {
        const callbacks = Array.from(this.callbacks.values());
        this.callbacks.clear();
        for (const callback of callbacks) {
            callback(time);
        }
    }
}

const asWindow = (win: FakeWindow) => win as unknown as Window;

describe('createAnimationFrameRouter', () => {
    it('Should schedule callbacks on the target window', () => {
        const main = new FakeWindow();
        const pip = new FakeWindow();
        const router = createAnimationFrameRouter(asWindow(main));
        router.setTarget(asWindow(pip));

        const callback = vi.fn();
        asWindow(main).requestAnimationFrame(callback);

        expect(main.pendingCount).toBe(0);
        expect(pip.pendingCount).toBe(1);
        pip.runFrame(16);
        expect(callback).toHaveBeenCalledWith(16);
    });

    it('Should keep a render loop running when the target changes', () => {
        const main = new FakeWindow();
        const pip = new FakeWindow();
        const router = createAnimationFrameRouter(asWindow(main));
        router.setTarget(asWindow(pip));

        let frames = 0;
        const loop = () => {
            frames++;
            asWindow(main).requestAnimationFrame(loop);
        };
        asWindow(main).requestAnimationFrame(loop);
        pip.runFrame();
        expect(frames).toBe(1);

        // The Picture-in-Picture window closes with a frame still pending
        pip.closed = true;
        router.setTarget(null);

        expect(main.pendingCount).toBe(1);
        main.runFrame();
        main.runFrame();
        expect(frames).toBe(3);
    });

    it('Should cancel callbacks wherever they are scheduled', () => {
        const main = new FakeWindow();
        const pip = new FakeWindow();
        const router = createAnimationFrameRouter(asWindow(main));
        router.setTarget(asWindow(pip));

        const callback = vi.fn();
        const id = asWindow(main).requestAnimationFrame(callback);
        router.setTarget(null);
        asWindow(main).cancelAnimationFrame(id);

        main.runFrame();
        pip.runFrame();
        expect(callback).not.toHaveBeenCalled();
    });

    it('Should cancel handles issued before it was installed', () => {
        const main = new FakeWindow();
        const callback = vi.fn();
        const handle = main.requestAnimationFrame(callback);

        const router = createAnimationFrameRouter(asWindow(main));
        router.setTarget(null);
        asWindow(main).cancelAnimationFrame(handle);

        main.runFrame();
        expect(callback).not.toHaveBeenCalled();
    });
});

describe('copyStyleSheets', () => {
    it('Should copy the rules of inline style sheets', () => {
        const style = document.createElement('style');
        style.textContent = '.a { color: red; }';
        document.head.appendChild(style);

        const target = document.implementation.createHTMLDocument();
        copyStyleSheets(document, target);
        style.remove();

        const copied = target.head.querySelector('style');
        expect(copied?.textContent).toContain('.a');
        expect(copied?.textContent).toContain('red');
    });

    it('Should link style sheets that have a URL', () => {
        const source = {
            styleSheets: [{
                href: 'https://server/web/main.css',
                media: { mediaText: 'screen' },
                get cssRules(): CSSRuleList {
                    throw new Error('cssRules should not be read');
                }
            }]
        } as unknown as Document;

        const target = document.implementation.createHTMLDocument();
        copyStyleSheets(source, target);

        const link = target.head.querySelector('link');
        expect(link?.rel).toBe('stylesheet');
        expect(link?.href).toBe('https://server/web/main.css');
        expect(link?.media).toBe('screen');
    });
});
