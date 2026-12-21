/* ANSWER TIMELINE - when things happened inside one recording.

   The per-answer figures say HOW MUCH ("face visible 62%", "left the tab
   twice"); HR also needs WHEN, so the recording can be skipped straight to
   the moment. Every mark is in seconds from the start of THIS recording,
   taken from the same clock that started the recorder, so a mark at 42.3
   is 42.3 seconds into the video HR plays.

   Moments, not a series. A span is kept only when something started and
   stopped ("looked away 41.0-44.2"), never a per-frame trace of where the
   candidate's head or eyes were - that is the line the schema draws for
   MetricsJson, and this stays on the right side of it.

   Kinds:
     reading     the question being read out (recording, microphone off)
     tab         the interview tab was hidden
     window      the candidate was working in another window
     layout      out of full screen / window smaller than the screen
     camera      camera picture black: covered, shutter, or too dark
     noface      no face in the picture
     lookaway    head turned away from the screen
     silence     a long silence (the room's silence prompt was up)
     mic         the microphone was muted at the system level
     offline     the connection dropped (recording carried on) */

export interface TimelineMark {
    k: string;      // kind, above
    s: number;      // start, seconds into the recording
    e?: number;     // end; absent for a moment rather than a span
}

export interface TimelineSnapshot {
    v: number;                  // format version
    answerStartSec: number;     // where the answer itself begins (after reading)
    durationSec: number;
    marks: TimelineMark[];
}

/* Short glitches are not moments. Per kind, how long a span must last to be
   kept; the pose tracker already holds a look-away for a second itself. */
const MIN_MS: { [kind: string]: number } = {
    noface: 2000,
    lookaway: 1000,
    camera: 1000,
    tab: 1000,
    window: 1000,
    layout: 1000,
    mic: 1000,
    offline: 1000
};

/* A runaway source must not grow the record without limit. */
const MAX_MARKS = 150;

export class AnswerTimeline {
    private t0 = 0;
    private answerAt = 0;
    private open: { [kind: string]: number } = {};
    private marks: TimelineMark[] = [];

    get running(): boolean { return this.t0 > 0; }

    /* The recorder has just started. */
    begin(at: number) {
        this.t0 = at;
        this.answerAt = 0;
        this.open = {};
        this.marks = [];
    }

    /* The question has been read; the answer starts here. */
    answerStarted(at: number) {
        if (!this.t0 || this.answerAt) { return; }
        this.answerAt = at;
        if (at - this.t0 >= 500) { this.push({ k: 'reading', s: 0, e: this.sec(at) }); }
    }

    /* Something began. A second "on" while it is already on is ignored. */
    on(kind: string, at?: number) {
        if (!this.t0) { return; }
        if (this.open[kind] != null) { return; }
        this.open[kind] = Math.max(this.t0, at || Date.now());
    }

    /* ...and stopped. Too short to be a moment, and it is dropped. */
    off(kind: string, at?: number) {
        var start = this.open[kind];
        if (start == null) { return; }
        delete this.open[kind];
        var end = at || Date.now();
        if (end - start < (MIN_MS[kind] || 0)) { return; }
        this.push({ k: kind, s: this.sec(start), e: this.sec(end) });
    }

    /* Both ends known at once (e.g. "back after 12s"). */
    span(kind: string, from: number, to: number) {
        if (!this.t0) { return; }
        from = Math.max(this.t0, from);
        if (to - from < (MIN_MS[kind] || 0)) { return; }
        this.push({ k: kind, s: this.sec(from), e: this.sec(to) });
    }

    /* The recording has stopped. Anything still going ends with it. */
    finish(at: number): TimelineSnapshot | null {
        if (!this.t0) { return null; }
        for (var kind in this.open) {
            if (this.open.hasOwnProperty(kind)) { this.off(kind, at); }
        }
        var snap: TimelineSnapshot = {
            v: 1,
            answerStartSec: this.answerAt ? this.sec(this.answerAt) : 0,
            durationSec: this.sec(at),
            marks: this.marks.slice().sort(function (a, b) { return a.s - b.s; })
        };
        this.t0 = 0;
        return snap;
    }

    private push(mark: TimelineMark) {
        if (this.marks.length < MAX_MARKS) { this.marks.push(mark); }
    }

    private sec(at: number): number {
        return Math.max(0, Math.round((at - this.t0) / 100) / 10);
    }
}
