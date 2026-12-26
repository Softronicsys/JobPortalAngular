/* WINDOW GUARD - is the interview the thing on the candidate's screen?

   The tab-switch check only hears "this tab is hidden". Split screen, a
   floating window or a second monitor all leave the interview tab visible,
   so none of them were caught. This adds what a web page CAN see:

     - focus:      the candidate clicked or typed in another window. The
                   interview window loses focus (blur) and gets it back later.
     - fullscreen: the interview runs full screen; leaving it (Esc, F11, a
                   window snap) is seen.
     - window:     where full screen is not available (iPhone Safari, or the
                   browser refused it), the window must still fill most of the
                   screen. A window snapped to half the screen is not ok.
     - display:    a second screen is connected. Chrome and Edge say so
                   (screen.isExtended); other browsers say nothing, and
                   nothing is assumed.

   What it CANNOT see, and no web page can: another window that is open but
   never clicked into, or a second device on the desk.

   This only observes and reports through callbacks. What to say to the
   candidate, what to hold and what to send to HR is the room's business. */

export interface WindowGuardEvents {
    /* The interview window got focus back after `awayMs` elsewhere. */
    focusReturned: (awayMs: number) => void;
    /* Full screen or the window size changed, so layoutOk may have. */
    layoutChanged: () => void;
}

/* Fallback size rule, against the space the screen offers the browser.
   outer* includes the browser's own toolbars, so a maximised window is ~100%
   and a window snapped to half the screen is ~50% wide. */
const MIN_WIDTH_SHARE = 0.85;
const MIN_HEIGHT_SHARE = 0.8;

const FULLSCREEN_WAIT_MS = 2000;

export class WindowGuard {
    private running = false;
    private blurredAt = 0;
    private hiddenSinceBlur = false;
    /* The browser refused full screen (policy, an embedded frame, a user
       setting). Then the size rule applies instead of trapping the
       candidate behind a button that can never work. */
    private fullscreenRefused = false;

    private onBlur: any = null;
    private onFocus: any = null;
    private onVisibility: any = null;
    private onFsChange: any = null;
    private onResize: any = null;

    constructor(private events: WindowGuardEvents) { }

    get fullscreenSupported(): boolean {
        var d: any = document;
        var el: any = document.documentElement;
        return !!(d.fullscreenEnabled || d.webkitFullscreenEnabled)
            && !!(el.requestFullscreen || el.webkitRequestFullscreen);
    }

    /* Whether this sitting insists on full screen. */
    get fullscreenRequired(): boolean {
        return this.fullscreenSupported && !this.fullscreenRefused;
    }

    get isFullscreen(): boolean {
        var d: any = document;
        return !!(d.fullscreenElement || d.webkitFullscreenElement);
    }

    get windowBigEnough(): boolean {
        var s: any = window.screen || {};
        var availW = s.availWidth || s.width || 0;
        var availH = s.availHeight || s.height || 0;
        if (!availW || !availH) { return true; }      // cannot tell: do not accuse
        var w = window.outerWidth || window.innerWidth;
        var h = window.outerHeight || window.innerHeight;
        return w >= availW * MIN_WIDTH_SHARE && h >= availH * MIN_HEIGHT_SHARE;
    }

    /* How much of the screen the window covers, for the report. */
    get windowPercent(): number {
        var s: any = window.screen || {};
        var area = (s.availWidth || 0) * (s.availHeight || 0);
        if (!area) { return 100; }
        var w = window.outerWidth || window.innerWidth;
        var h = window.outerHeight || window.innerHeight;
        return Math.max(0, Math.min(100, Math.round((w * h / area) * 100)));
    }

    /* The single answer to "is the interview laid out as required?" */
    get layoutOk(): boolean {
        return this.fullscreenRequired ? this.isFullscreen : this.windowBigEnough;
    }

    /* true, false, or null where the browser does not say. */
    get secondScreen(): boolean | null {
        var s: any = window.screen;
        return s && typeof s.isExtended === 'boolean' ? s.isExtended : null;
    }

    /* MUST be called straight from a click handler: browsers only allow full
       screen as the direct result of something the user did. */
    enterFullscreen(): Promise<boolean> {
        if (!this.fullscreenSupported) { return Promise.resolve(false); }
        if (this.isFullscreen) { return Promise.resolve(true); }

        var el: any = document.documentElement;
        var self = this;
        /* Once granted, the time limit below no longer applies: somebody who
           leaves full screen within those 2 seconds has left it, and must not
           be taken for a browser that cannot do it. */
        var granted = false;
        var refuse = function () {
            if (granted || self.isFullscreen) { return true; }
            self.fullscreenRefused = true;
            self.events.layoutChanged();
            return false;
        };

        var request: Promise<boolean>;
        try {
            var p = el.requestFullscreen ? el.requestFullscreen({ navigationUI: 'hide' }) : el.webkitRequestFullscreen();
            request = p && p.then
                ? p.then(function () { granted = true; return true; }, refuse)
                : Promise.resolve(true);
        } catch (e) {
            return Promise.resolve(refuse());
        }

        /* Some browsers (embedded views, some kiosk setups) neither grant nor
           refuse - the promise just never settles. Without a limit the
           candidate would press a button that silently does nothing for
           ever. After 2 seconds without full screen, the size rule takes
           over instead. */
        var timeout = new Promise<boolean>(function (resolve) {
            setTimeout(function () { resolve(refuse()); }, FULLSCREEN_WAIT_MS);
        });
        return Promise.race([request, timeout]);
    }

    exitFullscreen() {
        if (!this.isFullscreen) { return; }
        var d: any = document;
        try {
            var p = d.exitFullscreen ? d.exitFullscreen() : d.webkitExitFullscreen();
            if (p && p.catch) { p.catch(function () { /* already out */ }); }
        } catch (e) { /* already out */ }
    }

    start() {
        if (this.running) { return; }
        this.running = true;
        var self = this;

        this.onBlur = function () {
            self.blurredAt = Date.now();
            self.hiddenSinceBlur = !!document.hidden;
        };
        this.onFocus = function () {
            if (!self.blurredAt) { return; }
            var away = Date.now() - self.blurredAt;
            var wasHidden = self.hiddenSinceBlur;
            self.blurredAt = 0;
            self.hiddenSinceBlur = false;
            /* The tab itself was hidden in between: that is a tab switch,
               already reported by the room's own visibility check. */
            if (wasHidden) { return; }
            self.events.focusReturned(away);
        };
        this.onVisibility = function () {
            if (document.hidden && self.blurredAt) { self.hiddenSinceBlur = true; }
        };
        this.onFsChange = function () { self.events.layoutChanged(); };
        this.onResize = function () { self.events.layoutChanged(); };

        window.addEventListener('blur', this.onBlur);
        window.addEventListener('focus', this.onFocus);
        document.addEventListener('visibilitychange', this.onVisibility);
        document.addEventListener('fullscreenchange', this.onFsChange);
        document.addEventListener('webkitfullscreenchange', this.onFsChange);
        window.addEventListener('resize', this.onResize);

        /* Started while already elsewhere (it happens on a slow start). */
        if (typeof document.hasFocus === 'function' && !document.hasFocus()) {
            this.onBlur();
        }
    }

    stop() {
        if (!this.running) { return; }
        this.running = false;
        window.removeEventListener('blur', this.onBlur);
        window.removeEventListener('focus', this.onFocus);
        document.removeEventListener('visibilitychange', this.onVisibility);
        document.removeEventListener('fullscreenchange', this.onFsChange);
        document.removeEventListener('webkitfullscreenchange', this.onFsChange);
        window.removeEventListener('resize', this.onResize);
        this.blurredAt = 0;
        this.hiddenSinceBlur = false;
    }
}
