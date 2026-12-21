/* CAMERA WATCH - is there actually a picture?

   A covered lens, a laptop's privacy shutter or a camera pointed at the desk
   all give the browser a perfectly "live" video track. getUserMedia succeeds,
   the track never ends, and the room had no way to tell it was recording a
   black rectangle. The face tracker could not say so either: "no face found"
   is also what a candidate leaning out of frame looks like, and its numbers
   are only sent when it found a face at least once.

   So this looks at the picture itself. About twice a second it draws the
   video into a tiny canvas (32 x 18) and measures how bright the frame is and
   how much it varies. A covered or blocked camera is near-black AND flat. A
   dim room is dark but still has edges and texture, so the variation test is
   what stops it being mistaken for a covered lens - mostly. A genuinely
   pitch-dark room cannot be told apart from a covered lens, which is why the
   candidate is told "covered or too dark" rather than accused of covering it.

   Two uses:
     - live:    `blocked` flips after about a second of black frames and back
                after about a second of a real picture, so one dark frame
                (a blink of the auto-exposure) never raises the alarm.
     - summary: per answer, the share of samples that were blocked. Counting
                is switched on for the answer and off afterwards; the live
                check runs the whole time so the room can stop the interview
                starting on a black screen. */

/* Thresholds on 0-255 luma. Measured against a covered webcam (mean ~2-8,
   spread ~1-3) and a dim, lamp-lit room (mean ~25-40, spread ~15+). */
const DARK_MEAN = 18;
const FLAT_SPREAD = 8;

const SAMPLE_MS = 500;
/* Consecutive samples needed to change the live state: ~1 second. */
const FLIP_AFTER = 2;

export interface CameraSummary {
    /* Share of the measured samples where the picture was black/flat. */
    blockedPercent: number;
    sampleCount: number;
}

export class CameraWatch {
    blocked = false;

    private video: HTMLVideoElement | null = null;
    private handle: any = null;
    private canvas: HTMLCanvasElement | null = null;
    private ctx: CanvasRenderingContext2D | null = null;

    private streak = 0;           // consecutive samples disagreeing with `blocked`
    private counting = false;
    private samples = 0;
    private blockedSamples = 0;
    private unreadable = false;   // canvas refused to give pixels

    constructor(private onChange: (blocked: boolean) => void) { }

    /* Safe to call again with the same element; a new element replaces it. */
    start(video: HTMLVideoElement) {
        if (!video) { return; }
        this.video = video;
        if (this.handle) { return; }

        if (!this.canvas) {
            this.canvas = document.createElement('canvas');
            this.canvas.width = 32;
            this.canvas.height = 18;
            try {
                this.ctx = this.canvas.getContext('2d', { willReadFrequently: true } as any) as CanvasRenderingContext2D;
            } catch (e) {
                this.ctx = this.canvas.getContext('2d');
            }
        }

        var self = this;
        this.handle = setInterval(function () { self.sample(); }, SAMPLE_MS);
    }

    stop() {
        if (this.handle) { clearInterval(this.handle); this.handle = null; }
        this.streak = 0;
        this.setBlocked(false);
    }

    /* Per-answer counting. Called with the other observers. */
    beginCounting() {
        this.samples = 0;
        this.blockedSamples = 0;
        this.counting = true;
    }

    endCounting(): CameraSummary {
        this.counting = false;
        return this.summary();
    }

    summary(): CameraSummary {
        return {
            blockedPercent: this.samples > 0
                ? Math.round((this.blockedSamples / this.samples) * 1000) / 10
                : 0,
            sampleCount: this.samples
        };
    }

    /* Whether this browser could measure anything at all this answer. Absent
       data is sent as absent, never as "0% blocked". */
    get hasData(): boolean {
        return !this.unreadable && this.samples > 0;
    }

    private sample() {
        var v = this.video;
        if (!v || !this.ctx || this.unreadable) { return; }

        var dark: boolean;

        /* No frame at all yet, or none any more (a stalled or frozen device).
           Counted as no picture: from HR's side it is the same thing. */
        if (v.readyState < 2 || !v.videoWidth || !v.videoHeight) {
            dark = true;
        } else {
            var data: Uint8ClampedArray;
            try {
                this.ctx.drawImage(v, 0, 0, 32, 18);
                data = this.ctx.getImageData(0, 0, 32, 18).data;
            } catch (e) {
                /* A tainted canvas or an old browser. Stop measuring rather
                   than report every frame as blocked. */
                this.unreadable = true;
                this.setBlocked(false);
                return;
            }

            var n = data.length / 4;
            var sum = 0;
            var sumSq = 0;
            for (var i = 0; i < data.length; i += 4) {
                // Rec. 601 luma, close enough for "is anything there".
                var y = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
                sum += y;
                sumSq += y * y;
            }
            var mean = sum / n;
            var spread = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
            dark = mean < DARK_MEAN && spread < FLAT_SPREAD;
        }

        if (this.counting) {
            this.samples++;
            if (dark) { this.blockedSamples++; }
        }

        if (dark === this.blocked) {
            this.streak = 0;
            return;
        }
        this.streak++;
        if (this.streak >= FLIP_AFTER) {
            this.streak = 0;
            this.setBlocked(dark);
        }
    }

    private setBlocked(value: boolean) {
        if (this.blocked === value) { return; }
        this.blocked = value;
        try { this.onChange(value); } catch (e) { /* the room's problem, not ours */ }
    }
}
