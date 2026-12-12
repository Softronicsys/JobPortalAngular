/*
 * The interviewer's voice: says a line aloud and reports when it has finished.
 *
 * THE BROWSER'S OWN SPEECH ENGINE
 * Nothing to pay for, no key to protect, and the candidate's name and
 * questions are not sent anywhere by us. The price is that the voice depends
 * on the machine, so the best one available is picked (see pickVoice). To move
 * to a hosted voice, replace what happens inside sayNext(); nothing outside
 * this file knows how the sound is made.
 *
 * IT MUST NEVER HOLD UP AN INTERVIEW
 * The room waits for a question to be read before it starts recording, and
 * speech engines do fail silently: no voices installed, an event that never
 * arrives, a network voice with no network. So every piece is timed, and done()
 * always arrives - with false when nothing was actually heard.
 */

const STORAGE_KEY = 'ai-screening-voice';

/* Best first. "Natural" are Microsoft's neural voices in Edge; the Google ones
   come with Chrome; Samantha and Daniel with Apple devices; the last two are
   the plain Windows voices. */
const PREFERRED = [
    /\b(sonia|jenny|aria|libby)\b.*natural/i,
    /natural/i,
    /google uk english female/i,
    /google us english/i,
    /google uk english/i,
    /samantha/i,
    /daniel/i,
    /zira/i,
    /hazel/i
];

export class InterviewerVoice {

    /* The candidate's own choice, kept across a reload. */
    enabled = true;
    speaking = false;
    readonly supported: boolean;

    private synth: any = (window as any).speechSynthesis;
    private Utterance: any = (window as any).SpeechSynthesisUtterance;
    private voices: any[] = [];

    /* Goes up whenever speech is stopped or replaced, so a late event from an
       earlier line cannot finish the current one. */
    private run = 0;
    private timer: any = null;
    /* Chrome forgets an utterance nobody is holding, and its events with it. */
    private current: any = null;
    private primed = false;
    /* Whether this browser has ever actually spoken, and whether it has been
       given up on - so a machine with no voices costs one wait, not one per
       question. */
    private everHeard = false;
    private broken = false;

    constructor(private onSpeaking: (speaking: boolean) => void) {
        this.supported = !!this.synth && !!this.Utterance;
        if (!this.supported) { return; }

        try { this.enabled = localStorage.getItem(STORAGE_KEY) !== 'off'; } catch (e) { /* storage blocked */ }

        /* Filled in some time after the page loads, on most browsers. */
        var self = this;
        this.voices = this.synth.getVoices() || [];
        this.synth.onvoiceschanged = function () { self.voices = self.synth.getVoices() || []; };
    }

    get on(): boolean { return this.supported && this.enabled && !this.broken; }

    setEnabled(enabled: boolean) {
        this.enabled = enabled;
        try { localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch (e) { /* storage blocked */ }
        if (!enabled) { this.stop(); }
    }

    /* Call straight from a click. Safari only allows speech once it has been
       started inside one, and the lines that matter come later, after the
       camera or the server has answered. */
    prime() {
        if (!this.on || this.primed) { return; }
        this.primed = true;
        try {
            var u = new this.Utterance(' ');
            u.volume = 0;
            this.synth.speak(u);
        } catch (e) { /* the real lines are guarded by their own timers */ }
    }

    /* Replaces anything being said. done(spoken) is called once, unless stop()
       or another say() comes first - whoever did that has moved on. */
    say(text: string, done?: (spoken: boolean) => void) {
        this.stop();
        var pieces = this.on ? splitForSpeech(speakable(text)) : [];
        if (pieces.length === 0) {
            if (done) { done(false); }
            return;
        }
        this.setSpeaking(true);
        this.sayNext(pieces, 0, this.run, false, done);
    }

    stop() {
        this.run++;
        clearTimeout(this.timer);
        this.current = null;
        if (this.supported && this.speaking) { try { this.synth.cancel(); } catch (e) { /* idle */ } }
        this.setSpeaking(false);
    }

    /* A sentence at a time: Chrome's network voices go silent about fifteen
       seconds into one long utterance. */
    private sayNext(pieces: string[], index: number, run: number,
                    heard: boolean, done: (spoken: boolean) => void) {
        var self = this;
        if (run !== this.run) { return; }

        if (index >= pieces.length) {
            this.current = null;
            this.setSpeaking(false);
            if (done) { done(heard); }
            return;
        }

        /* Chosen for each piece: an English line may introduce an Urdu question. */
        var voice = this.pickVoice(pieces[index]);
        if (voice === undefined) { this.sayNext(pieces, index + 1, run, heard, done); return; }

        var started = false, finished = false;
        var next = function (failed: boolean) {
            if (finished || run !== self.run) { return; }
            finished = true;
            clearTimeout(self.timer);
            /* One piece that will not play means the rest will not either. */
            if (failed) { try { self.synth.cancel(); } catch (e) { /* idle */ } }
            self.sayNext(pieces, failed ? pieces.length : index + 1, run, heard || started, done);
        };

        var u = new this.Utterance(pieces[index]);
        if (voice) { u.voice = voice; u.lang = voice.lang; } else { u.lang = 'en-US'; }
        u.rate = 0.95;
        u.onstart = function () {
            if (finished || run !== self.run) { return; }
            started = true;
            self.everHeard = true;
            clearTimeout(self.timer);
            /* Far longer than it can take: about twice a slow reading pace. */
            self.timer = setTimeout(function () { next(true); }, 5000 + pieces[index].length * 130);
        };
        u.onend = function () { next(false); };
        u.onerror = function () { next(true); };

        this.current = u;
        this.timer = setTimeout(function () {
            if (started) { return; }
            if (!self.everHeard) { self.broken = true; }
            next(true);
        }, 4000);
        try { this.synth.speak(u); } catch (e) { next(true); }
    }

    private setSpeaking(speaking: boolean) {
        if (this.speaking === speaking) { return; }
        this.speaking = speaking;
        this.onSpeaking(speaking);
    }

    /* undefined means "do not read this at all": Urdu read by an English voice
       is noise. null leaves the choice to the browser. */
    private pickVoice(text: string): any {
        var urdu = /[؀-ۿ]/.test(text);
        var usable = this.voices.filter(v =>
            (urdu ? /^ur/i : /^en/i).test(v.lang)
            /* Network voices cannot speak while offline. */
            && (navigator.onLine || v.localService));

        if (urdu) { return usable[0]; }

        for (var i = 0; i < PREFERRED.length; i++) {
            for (var j = 0; j < usable.length; j++) {
                if (PREFERRED[i].test(usable[j].name)) { return usable[j]; }
            }
        }
        return usable.filter(v => /^en[-_](GB|US)/i.test(v.lang))[0] || usable[0] || null;
    }
}

/* Written English into something that reads aloud properly. Questions and role
   names are typed by HR for the eye: "Jr. Associate", "AP/AR", "e.g.". */
export function speakable(text: string): string {
    return (text || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&amp;/gi, '&').replace(/&nbsp;/gi, ' ')
        .replace(/\be\.?g\.,?/gi, 'for example,')
        .replace(/\bi\.e\.,?/gi, 'that is,')
        .replace(/\betc\.(?=\s+[A-Z]|\s*$)/g, 'etcetera.')
        .replace(/\betc\b\.?/gi, 'etcetera')
        .replace(/\bvs\b\.?/gi, 'versus')
        .replace(/\bJr\b\.?/g, 'Junior')
        .replace(/\bSr\b\.?/g, 'Senior')
        .replace(/\bAsst\b\.?/gi, 'Assistant')
        .replace(/\bMgr\b\.?/gi, 'Manager')
        .replace(/\band\/or\b/gi, 'or')
        .replace(/\s*&\s*/g, ' and ')
        /* "AP/AR" is said "AP AR"; "he/she" is said "he or she". */
        .replace(/\b([A-Z]{2,})\s*\/\s*(?=[A-Z]{2,}\b)/g, '$1 ')
        .replace(/([A-Za-z])\s*\/\s*(?=[A-Za-z])/g, '$1 or ')
        .replace(/[*_#•]+/g, ' ')
        .replace(/\s*[–—]\s*/g, ', ')
        .replace(/\s+/g, ' ')
        .trim();
}

/* Sentences, with a very long one broken again at its commas. A full stop or a
   comma only counts with a space after it, so "3.5 years" and "1,000" stay
   whole. */
export function splitForSpeech(text: string): string[] {
    var pieces: string[] = [];
    (text.match(/.+?(?:[.!?\u06D4\u061F]+(?=\s|$)|$)/g) || []).forEach(function (sentence) {
        var line = '';
        sentence.split(/,(?=\s)/).forEach(function (clause, i) {
            if (line && line.length + clause.length > 180) { pieces.push(line + ','); line = clause; return; }
            line += (i > 0 ? ',' : '') + clause;
        });
        pieces.push(line);
    });
    return pieces.map(p => p.trim()).filter(p => /[A-Za-z0-9\u0600-\u06FF]/.test(p));
}

/* "SARA KHAN" -> "Sara". Capitals are spelled out letter by letter by some
   voices. Empty when there is nothing that can be said as a name. */
export function firstName(fullName: string): string {
    var parts = (fullName || '').trim().split(/\s+/).filter(p =>
        p.replace(/\./g, '').length > 1 && !/^(mr|mrs|ms|miss|dr|engr|prof)\.?$/i.test(p));
    if (parts.length === 0) { return ''; }
    var name = parts[0];
    return name === name.toUpperCase() || name === name.toLowerCase()
        ? name.charAt(0).toUpperCase() + name.substring(1).toLowerCase()
        : name;
}
