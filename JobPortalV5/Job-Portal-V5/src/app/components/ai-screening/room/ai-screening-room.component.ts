import {
    Component, OnInit, OnDestroy, AfterViewChecked, ViewChild, ElementRef, NgZone
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import {
    AiScreeningService,
    ScreeningRoomAccess,
    ScreeningQuestion,
    ScreeningTheme
} from '@app/Service/ai-screening.service';
import { GetCompanyParameter } from '@app/Service/CompanyParameter.service';
import { JobPortalSessionService } from '@app/Shared/Services/jobportal-session.service';
import { applyScreeningTheme } from '../screening-theme';
import { SpeechMonitor, playSilenceCue } from '../speech-monitor';
import { InterviewerVoice, firstName } from '../interviewer-voice';
import { PoseTracker } from '../pose-tracker';
import { CameraWatch, CameraSummary } from '../camera-watch';
import { WindowGuard } from '../window-guard';
import { AnswerTimeline, TimelineSnapshot } from '../answer-timeline';
import { HttpEventType } from '@angular/common/http';
import {
    PendingAnswer, RecordingChunk, pendingKey, savePendingAnswer, deletePendingAnswer,
    loadPendingAnswers, appendRecordingChunk, clearRecordingChunks
} from '../pending-answers';

/* MediaRecorder is absent from the DOM typings shipped with TypeScript 2.7,
   which is what this project builds with. */
declare var MediaRecorder: any;

/* A random id in GUID form; crypto.randomUUID is too new for some browsers. */
function newUploadId(): string {
    var bytes = new Uint8Array(16);
    (window.crypto || (window as any).msCrypto).getRandomValues(bytes);
    var hex = '';
    for (var i = 0; i < 16; i++) { hex += ('0' + bytes[i].toString(16)).slice(-2); }
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/*
 * The AI screening interview room.
 *
 * Reached from the SECOND email, with the room token in the link. That token
 * is the credential: it is replayed in X-Room-Token on every call, and the API
 * additionally requires the attempt to be InProgress and inside its time
 * window, so a token cannot be used before the room was properly opened or
 * after the interview ends.
 *
 * CAMERA ACCESS IS AN EXPLICIT BUTTON, AND HAS TO BE
 * "Grant Access" is not a styling choice copied from the prototype - it is the
 * only reliable way to get the prompt. Browsers show the camera/microphone
 * dialog only for a getUserMedia() call made inside the user-activation window
 * of a real click. Call it on page load, or after a couple of awaited HTTP
 * round-trips, and the prompt is suppressed SILENTLY: no error, no dialog,
 * just a page that never gets a camera. That is the worst kind of failure,
 * because the interview looks like it is working.
 *
 * ONE CONSENT CONTROL, TWO CONSENT ROWS
 * The applicant ticks one box covering recording and AI analysis. Accepting it
 * records BOTH rows the API requires (Terms and Recording). Our schema storing
 * consent in two places is not a reason to ask a person to agree twice.
 *
 * ONE ANSWER AT A TIME, UPLOADED AS IT FINISHES
 * Not one file at the end. A dropped connection then costs one answer rather
 * than the whole interview, and GetProgress tells us which question to resume
 * from - so reopening the link after a crash picks up where it stopped.
 */
@Component({
    selector: 'app-ai-screening-room',
    templateUrl: './ai-screening-room.component.html',
    styleUrls: ['./ai-screening-room.component.css']
})
export class AiScreeningRoomComponent implements OnInit, OnDestroy, AfterViewChecked {

    /* 'loading' | 'consent' | 'arming' | 'ready' | 'recording' | 'uploading'
       | 'offline' | 'done' | 'error' | 'superseded' */
    state = 'loading';

    /* LOSING THE CONNECTION.
       A recorded answer is kept - in memory as `pending`, and on disk in
       IndexedDB (pending-answers.ts) - from the moment its recording stops
       until the server confirms it. If the connection is down when it is
       sent, or drops while it is going, the room goes to 'offline': it asks
       the candidate to reconnect and not to close the page, and does not move
       on. It retries on its own, on the browser's 'online' event and on a
       timer, and the next question appears only once the answer is stored.

       Recording itself needs no connection, so dropping mid-answer does not
       stop it; the candidate sees a banner (networkDown) and the answer waits
       like any other once they finish. */
    networkDown = false;
    uploadPercent = 0;

    /* A RECORDED ANSWER IS NEVER THROWN AWAY, AND NEVER ASKED FOR AGAIN.
       Whatever the server says - too large, busy, broken - the answer stays
       here and on disk and is sent again until it is stored. saveTrouble
       marks the case where the connection is fine and the server is not, so
       the screen does not claim the candidate is offline. */
    saveTrouble = false;
    /* Under 1 MB, the smallest default limit among common web servers, with
       room for the form around it. Halved if a server refuses even that. */
    private pieceBytes = 900 * 1024;
    private readonly minPieceBytes = 32 * 1024;
    /* The API has no piece-by-piece upload yet: send answers whole. */
    private wholeUploads = false;
    /* What the room is waiting to deliver: an answer, the final submit, or
       neither (the connection dropped between questions - nothing is owed,
       but the interview must not carry on without a connection). */
    private pending: PendingAnswer = null;
    private pendingFinish = false;
    private uploadSub: any = null;
    private finishSub: any = null;
    private retryHandle: any = null;
    private readonly retryMs = 5000;
    private watchdogHandle: any = null;
    private lastProgressAt = 0;
    /* No upload progress for this long and the upload is presumed dead.
       Generous, because after the last byte goes the server still has to
       store the file before it answers. */
    private readonly stallMs = 45000;
    private onlineHandler: any = null;
    private offlineHandler: any = null;
    private beforeUnloadHandler: any = null;
    /* Answers left over from an earlier page load, being delivered before
       the interview continues. */
    private leftovers: PendingAnswer[] = [];
    private deliveringLeftovers = false;
    private saving: Promise<void> = Promise.resolve();
    private chunkWrites: Promise<void> = Promise.resolve();
    private pageHideHandler: any = null;
    private leftoversDelivered = 0;
    private leftoversInterrupted = 0;

    /* ONE ACTIVE TAB.
       Every page load is its own room session (AiScreeningService.
       roomSessionId). Once the interview has started this tab claims it; the
       newest claim wins, so reopening the link elsewhere takes over and this
       tab goes to 'superseded'. It finds out three ways, fastest first: a
       BroadcastChannel message from a tab in the same browser, the heartbeat
       below, or a 409 on its next write. */
    private heartbeatHandle: any = null;
    private readonly heartbeatMs = 10000;
    private channel: any = null;
    /* Set when this tab has been replaced, so the recorder's onstop does not
       upload a half answer over the top of the tab that took over. */
    private discardRecording = false;
    /* True while THIS tab holds the interview (claimed, guards running). */
    private holdsSession = false;
    /* True when this tab was stopped before it began - it opened a link that
       was already running elsewhere. Continuing here then just carries on
       into the normal start; there is no recording here to recover. */
    pendingResume = false;

    /* TAB SWITCHING.
       A page cannot stop someone switching tabs, so this detects it instead:
       the moment the tab is hidden is noted, and on return the absence is
       reported to HR and the candidate is told it was recorded. */
    tabWarning = '';
    private tabSwitchCount = 0;
    private hiddenAt = 0;
    private hiddenWhileRecording = false;
    private hiddenQuestionId = 0;
    private visibilityHandler: any = null;

    /* LOSING THE CAMERA OR MICROPHONE (scenarios 3, 4 and 5).
       An unplugged device, or permission withdrawn from the address bar,
       ends its track. If that happens mid-answer, the recording stops and
       what was captured is kept AS the answer - the same rule as a refresh,
       so pulling a cable never buys a second attempt. The interview then
       holds on the 'device' screen until a working camera and microphone are
       back, and only then shows the next question. HR sees both the loss and
       how long the pause lasted.

       deviceLost: '' | 'camera' | 'microphone' | 'permission'. */
    deviceLost = '';
    deviceLostWhileRecording = false;
    /* The microphone is connected but muted (hardware switch, OS setting).
       Not a pause - it may come straight back - just a warning. */
    micMuted = false;
    /* Camera or microphone access is already blocked for this site, known
       before Grant Access is pressed, so the page can say how to unblock it
       instead of offering a button that silently does nothing. */
    permissionBlocked = false;
    private deviceLostAt = 0;
    private watchedStream: any = null;
    private deviceChangeHandler: any = null;
    private permissionStatuses: any[] = [];
    private deviceWatchOn = false;

    token = '';
    access: ScreeningRoomAccess = null;
    errorMsg = '';
    notice = '';

    /* consent - one control, as the prototype.

       v2 names the three analyses separately (recording, non-verbal /
       behavioural, voice) instead of the single "analyzed by AI" of v1. The
       version is stamped on every tblAIScreeningConsent row, so a consent
       given against the older wording stays distinguishable rather than being
       silently re-interpreted as agreement to something broader. */
    agreeConsent = false;
    private readonly policyVersion = 'v2';

    /* Before the interview, on a screen too small to show the device check and
       the consent together: which of the two is on show. Ignored on a larger
       screen, where both are. */
    setupStep = 1;

    /* devices */
    cameras: any[] = [];
    mics: any[] = [];
    speakers: any[] = [];
    selectedCameraId = '';
    selectedMicId = '';
    selectedSpeakerId = '';

    /* The device test. micLevel is 0-100 and drives the meter; speakerTested
       and micSeenSound are what the applicant is actually told. */
    micLevel = 0;
    micSeenSound = false;
    speakerTested = false;
    speakerSupported = true;
    private audioCtx: any = null;
    private analyser: any = null;
    private meterTimer: any = null;

    /* questions */
    questions: ScreeningQuestion[] = [];
    currentIndex = 0;
    answeredIds: number[] = [];

    /* recording */
    secondsLeft = 0;
    mediaStream: any = null;
    private recorder: any = null;
    private chunks: any[] = [];
    private tickHandle: any = null;
    private startedAt = 0;

    /* What the room observes while an answer is recorded. Both are
       best-effort: either can fail to start and the interview carries on
       without its numbers. See speech-monitor.ts and pose-tracker.ts. */
    private speech: SpeechMonitor = new SpeechMonitor(30);
    private pose: PoseTracker = new PoseTracker();
    private poseActive = false;

    /* Whether the camera is showing anything at all - see camera-watch.ts.
       A covered lens still gives a "live" stream, so without this the room
       happily recorded a black screen and nobody was told.
         - Before the interview, and in front of START ANSWERING, a black
           picture stops them going on: nothing has started yet.
         - During an answer it only warns; cutting someone off mid-answer for
           a flicker would be unfair. How long it was black is sent with the
           answer's metrics, for HR to see. */
    cameraBlocked = false;
    private camera = new CameraWatch((blocked) => {
        if (blocked) { this.timeline.on('camera'); } else { this.timeline.off('camera'); }
        this.zone.run(() => { this.cameraBlocked = blocked; });
    });
    /* Taken when the answer's observers stop, so a slow upload cannot mix
       it up with the next answer's count. */
    private answerCamera: CameraSummary | null = null;

    /* THE INTERVIEW WINDOW - see window-guard.ts.
       The tab check alone missed split screen, floating windows and second
       monitors, because the tab stays visible. So the interview runs full
       screen (or, where a browser cannot, in a window filling the screen),
       working in another window is counted, and a second screen is noted.
         - Between questions the next one waits until the layout is back.
         - During an answer it warns and records; the answer carries on.
       Everything is reported to HR as what happened, never as a verdict. */
    layoutOk = true;
    focusLossCount = 0;
    private guard = new WindowGuard({
        focusReturned: (ms) => { this.zone.run(() => { this.onWindowFocusReturned(ms); }); },
        layoutChanged: () => { this.zone.run(() => { this.onLayoutChanged(); }); }
    });
    private layoutLostAt = 0;
    private layoutLostKind = '';
    private layoutLostWhileRecording = false;
    private layoutLostQuestionId = 0;
    private layoutLostPercent = 100;
    private secondScreenReported = false;

    get fullscreenRequired(): boolean { return this.guard.fullscreenRequired; }

    /* THE QUESTION IS PART OF THE RECORDING - see beginReading(). */
    reading = false;            // recording, question still being read
    voiceReading = false;       // ...by the interviewer's voice (microphone off)
    readCountdown = 0;          // ...or silently, this many seconds left
    private readTimer: any = null;
    private readToken = 0;
    private abandoning = false;

    /* When things happened inside the answer, for HR to skip to. */
    private timeline = new AnswerTimeline();
    private answerTimeline: TimelineSnapshot | null = null;

    /* Shown when the applicant is prompted for silence, as a companion to
       the spoken alert - and as the whole alert on a browser with no speech
       synthesis, which is the case on some Android builds. */
    silenceNotice = '';

    /* THE INTERVIEWER'S VOICE.
       Welcomes the candidate, reads each question and speaks the alerts. Two
       rules hold throughout:
         - A question is read BEFORE its recording and its clock start, so the
           reading is never part of the answer and costs no answer time.
         - Everything spoken is also on the screen, so nothing is lost with
           the sound down, the voice off or a browser that cannot speak. */
    voice = new InterviewerVoice((speaking) => {
        this.speech.hold(speaking);
        if (!speaking) { this.voiceEndedAt = Date.now(); }
        this.zone.run(() => { this.voiceSpeaking = speaking; });
    });
    voiceSpeaking = false;
    private voiceEndedAt = 0;
    private welcomed = false;
    private delayedLine: any = null;

    /* The lead-in before an auto-started answer, in seconds. 0 means no
       countdown is running. */
    autoStartIn = 0;
    private leadInHandle: any = null;

    /* Negotiated once per recording. Safari produces MP4 and cannot produce
       WebM; Chrome and Firefox do the opposite. Recording with a hardcoded
       container is how an iPhone ends up uploading a zero-byte file. */
    private recordingMime = '';
    /* The <video> lives inside an *ngIf, so it does not exist while the camera
       is being opened. This tracks whether the live stream has actually been
       attached to it; see ngAfterViewChecked. */
    private streamAttached = false;

    @ViewChild('preview') preview: ElementRef;

    constructor(private route: ActivatedRoute,
                private api: AiScreeningService,
                private zone: NgZone,
                private host: ElementRef,
                private session: JobPortalSessionService,
                public company: GetCompanyParameter) { }

    /* The portal account behind this page, if there is one. An emailed link
       needs none, so this is for show: the token is still the credential. */
    signedInName = '';

    /* Links out of the room only while there is no interview to lose. */
    get canLeave(): boolean { return !this.interviewRunning && this.state !== 'arming'; }

    ngOnInit() {
        this.session.whoIsSignedIn().subscribe(name => { this.signedInName = name; });

        this.token = this.route.snapshot.queryParams['token'] || '';

        if (!this.token) {
            this.fail('This interview link is incomplete. Please use the link exactly as it appears in your email.');
            return;
        }

        this.api.openInterview(this.token).subscribe(
            access => {
                this.access = access;

                /* The company's colours, before anything is painted. */
                applyScreeningTheme(this.host, 'air', access.Theme);

                /* Scenario 5 at the start: say how to unblock the camera
                   before the candidate presses a button that cannot work. */
                this.checkPermissionBlocked();

                this.questions = access.Questions || [];

                if (this.questions.length === 0) {
                    this.fail('No questions have been set up for this interview. Please contact HR.');
                    return;
                }

                /* Resume rather than restart: if answers already exist the
                   applicant is reconnecting after a drop.

                   Only worth asking once the interview has actually been
                   started. On a first visit the attempt is still Waiting,
                   there is nothing to resume, and GetProgress would be
                   refused for exactly that reason - a failed call whose
                   failure means nothing is wrong. */
                /* Listening from the moment the page opens, not only once
                   this tab has started: a tab still on the consent screen
                   must hear that another tab has just begun the interview. */
                this.openChannel(access.AttemptId);

                if (!access.HasStarted) {
                    if (!this.pendingResume) { this.state = 'consent'; }
                    return;
                }

                /* THE NEWEST PAGE WINS, WITHOUT BEING ASKED TO.
                   This page used to ask the server first whether another copy
                   was still open, and stop at "open somewhere else" if so. But
                   the server cannot tell a page that is still open from one
                   that was closed seconds ago - a closed browser still counted
                   for half a minute - so a candidate coming back after closing
                   their browser was told the interview was open elsewhere.

                   Now the page that was opened most recently simply carries
                   on. Pressing START claims the interview, and any older copy
                   still open is the one told to stop, with the choice to
                   switch back to itself. */
                this.loadResume();
            },
            err => {
                this.fail(this.messageFrom(err, 'This interview link is not valid. Please contact HR.'));
            });
    }

    /* Resume rather than restart: if answers already exist the applicant is
       reconnecting after a drop, and goes to the first unanswered question. */
    private loadResume() {
        this.api.getProgress(this.token, this.access.AttemptId).subscribe(
            progress => {
                /* Another tab may have spoken up while this was in flight. */
                if (this.pendingResume) { return; }
                if (progress && progress.AnsweredCount > 0) {
                    this.answeredIds = (progress.Answers || [])
                        .map(a => a.AttemptQuestionId)
                        .filter(id => !!id);
                    this.currentIndex = this.firstUnansweredIndex();
                    this.notice = 'Welcome back — we picked up where you left off.';
                }
                this.state = 'consent';
            },
            () => { if (!this.pendingResume) { this.state = 'consent'; } });
    }

    /* Attaches the camera stream to the <video> once that element exists.
       It cannot be done where the stream arrives: the element is inside an
       *ngIf and the ViewChild is undefined at that point, so assigning there
       silently does nothing. Guarded so it runs once, not on every change
       detection pass. */
    ngAfterViewChecked() {
        if (this.streamAttached || !this.mediaStream) { return; }
        if (!this.preview || !this.preview.nativeElement) { return; }

        this.preview.nativeElement.srcObject = this.mediaStream;
        this.streamAttached = true;
        this.camera.start(this.preview.nativeElement);
    }

    ngOnDestroy() {
        this.stopReadTimer();
        this.stopTicking();
        this.cancelLeadIn();
        this.stopMicMeter();
        this.stopObservers();
        this.camera.stop();
        this.releaseCamera();
        this.stopGuards();
        this.hush();
    }

    /* ---- the interviewer's voice ------------------------------------------ */

    /* Says a line that is not a question. Over a question being read, the
       line goes first and the question starts again, so neither is lost.
       During the countdown it is left to the screen: recording is seconds
       away and would cut it off.

       NEVER WHILE RECORDING. The voice comes out of the speakers and straight
       back into the microphone, so HR would hear it over the answer, and a
       browser's echo cancelling does not cover its speech engine. Everything
       that can happen during an answer has its own alert on the screen. */
    private announce(text: string) {
        /* While the voice reads the question the microphone is off, so a line
           can go in front of the question, which is then read again. */
        if (this.reading && this.voiceReading) { this.readAloud(text); return; }
        if (this.state === 'recording') { return; }
        this.voice.say(text);
    }

    /* After a moment, and only if it is still true by then. */
    private announceSoon(text: () => string, ms: number) {
        clearTimeout(this.delayedLine);
        this.delayedLine = setTimeout(() => {
            var line = text();
            if (line) { this.announce(line); }
        }, ms);
    }

    private hush() {
        clearTimeout(this.delayedLine);
        this.voice.stop();
    }

    toggleVoice() {
        this.voice.setEnabled(!this.voice.enabled);
        if (this.voice.enabled) {
            this.voice.prime();
            if (this.state !== 'recording') { this.announce('The interviewer\'s voice is on.'); }
            return;
        }
        clearTimeout(this.delayedLine);
        /* Turned off half way through a question: they can read it. */
        if (this.reading && this.voiceReading) { this.readSilently(); }
    }

    /* Once, when the camera first opens: the first moment a browser allows
       sound, and they are looking at themselves on the screen. */
    private welcome() {
        if (this.welcomed || this.state !== 'consent') { return; }
        this.welcomed = true;

        var name = firstName(this.access.CandidateName);
        var role = (this.access.RoleName || '').trim();
        var n = this.totalCount;

        if (this.access.HasStarted) {
            this.announce('Welcome back' + (name ? ', ' + name : '') + '. '
                + (this.answeredCount > 0
                    ? 'You have answered ' + this.answeredCount + ' of ' + n + ' questions, and we will carry on from where you left off. '
                    : '')
                + 'Please check your camera and microphone. When you are ready, accept the consent and press Start AI Interview.');
            return;
        }
        this.announce('Hello' + (name ? ', ' + name : '') + ', and welcome. I am your AI interviewer'
            + (role ? ' for the ' + role + ' role' : '') + '. I will ask you '
            + (n === 1 ? 'one question' : n + ' questions, one at a time') + '. '
            + 'Please check your camera and microphone first. '
            + 'When you are ready, accept the consent and press Start AI Interview.');
    }

    /* The button in front of the first question, and of the next one after an
       interruption. */
    startQuestion() {
        /* The deliberate start of an answer. Not on a black picture. */
        if (this.cameraBlocked) { return; }
        /* Not outside full screen either. Pressing the button IS the way back
           in - it is a click, which is what full screen needs - and the
           question starts once the browser has done it. */
        if (!this.layoutOk) {
            if (!this.guard.fullscreenRequired) { return; }
            this.guard.enterFullscreen().then(() => {
                this.zone.run(() => {
                    this.onLayoutChanged();
                    if (this.layoutOk) { this.startQuestion(); }
                });
            });
            return;
        }
        this.voice.prime();
        this.startRecording('');
    }

    /* ---- reading the question, inside the recording ---------------------

       WHY THE RECORDING STARTS WITH THE QUESTION
       It used to start only after the question had been read out and a
       three-second count. That gap - often 20 seconds or more, with the
       question already on the screen - was watched by nothing: another
       window, a covered camera, a phone, none of it reached the video, the
       answer's percentages or the "while recording" reports.

       Now the recorder starts the moment the question appears, and every
       check runs from then on.
         - The interviewer's voice must not end up in the answer (speakers
           feed straight back into the microphone, and echo cancelling does
           not cover the speech engine), so the microphone track is switched
           off while it reads. HR sees the candidate listening, in silence.
         - The answer clock starts when the reading ends. START ANSWERING NOW
           ends it sooner.
         - Without the voice there is a short silent read instead, sized to
           the question (3-15 seconds).
       The timeline records where the answer begins, so HR can skip the
       reading. */
    private beginReading(opening: string) {
        this.reading = true;
        this.speech.hold(true);
        if (this.voice.on) { this.readAloud(opening); } else { this.readSilently(); }
    }

    private readAloud(opening: string) {
        var q = this.currentQuestion;
        if (!q || !this.reading) { return; }

        this.stopReadTimer();
        this.voiceReading = true;
        this.setMicLive(false);
        var token = ++this.readToken;

        this.voice.say((opening ? opening + ' ' : '')
            + (this.totalCount === 1 ? 'Here is your question. '
                : this.isLastQuestion ? 'Here is the last question. '
                : 'Question ' + (this.currentIndex + 1) + '. ')
            /* Without its own full stop the next sentence would run into it. */
            + (q.QuestionText || '').trim().replace(/([^.!?\u06D4\u061F])$/, '$1.')
            + (q.TimeLimitSeconds > 0 ? ' You have ' + this.spokenTime(q.TimeLimitSeconds) + ' to answer.' : ''),
            (spoken) => this.zone.run(() => {
                if (token !== this.readToken || !this.reading) { return; }
                /* Nothing was heard - no voice on this machine. They read it
                   themselves rather than being dropped straight into the
                   answer. */
                if (!spoken) { this.readSilently(); return; }
                this.endReading();
            }));
    }

    private readSilently() {
        if (!this.reading) { return; }
        this.readToken++;
        this.voiceReading = false;
        this.voice.stop();
        this.setMicLive(true);
        this.speech.hold(true);

        var q = this.currentQuestion;
        var words = q ? (q.QuestionText || '').split(/\s+/).filter(function (w) { return !!w; }).length : 0;
        this.stopReadTimer();
        this.readCountdown = Math.min(15, Math.max(3, Math.ceil(words / 4)));
        this.readTimer = setInterval(() => {
            this.zone.run(() => {
                this.readCountdown--;
                if (this.readCountdown <= 0) { this.endReading(); }
            });
        }, 1000);
    }

    /* The answer begins: the voice has finished, the silent read has run
       out, or the candidate pressed START ANSWERING NOW. */
    endReading() {
        if (!this.reading || this.state !== 'recording') { return; }
        this.clearReading();
        this.timeline.answerStarted(Date.now());
        var q = this.currentQuestion;
        this.secondsLeft = q && q.TimeLimitSeconds > 0 ? q.TimeLimitSeconds : 0;
        if (this.secondsLeft > 0) { this.startTicking(); }
    }

    private clearReading() {
        var wasReading = this.reading;
        this.reading = false;
        this.voiceReading = false;
        this.readToken++;
        this.stopReadTimer();
        if (wasReading) { this.voice.stop(); }
        this.setMicLive(true);
        this.speech.hold(false);
    }

    private stopReadTimer() {
        if (this.readTimer) { clearInterval(this.readTimer); this.readTimer = null; }
        this.readCountdown = 0;
    }

    /* Switches the microphone into or out of the recording. A disabled
       track records silence; the stream itself stays open. */
    private setMicLive(on: boolean) {
        var s = this.mediaStream;
        if (!s || !s.getAudioTracks) { return; }
        var tracks = s.getAudioTracks();
        for (var i = 0; i < tracks.length; i++) { tracks[i].enabled = on; }
    }

    /* The recording stopped while the question was still being read - the
       camera or microphone went, say. Nothing was answered, so nothing is
       kept: the same question is asked again once things work. */
    private abandonTake() {
        this.clearReading();
        this.stopTicking();
        this.stopObservers();
        this.answerTimeline = null;
        this.abandoning = true;
        try { this.recorder.stop(); } catch (e) { this.abandoning = false; }
        this.forgetTake();
        this.state = 'ready';
    }

    private forgetTake() {
        this.chunks = [];
        var q = this.currentQuestion;
        if (!q || !this.access) { return; }
        var key = pendingKey(this.access.AttemptId, q.AttemptQuestionId);
        this.chunkWrites = this.chunkWrites.then(function () { return clearRecordingChunks(key); });
    }

    private spokenTime(seconds: number): string {
        var m = Math.floor(seconds / 60), s = seconds % 60;
        var unit = function (n: number, name: string) { return n + ' ' + name + (n === 1 ? '' : 's'); };
        return (m ? unit(m, 'minute') : '') + (m && s ? ' and ' : '') + (s || !m ? unit(s, 'second') : '');
    }

    /* ---- camera ----------------------------------------------------------- */

    /* MUST be called straight from a click - see the class comment. */
    grantAccess() {
        this.errorMsg = '';
        this.voice.prime();
        this.openStream(null, null);
    }

    switchDevice() {
        if (!this.mediaStream) { return; }
        this.releaseCamera();
        this.openStream(this.selectedCameraId || null, this.selectedMicId || null);
    }

    private openStream(cameraId: string, micId: string) {
        var nav: any = navigator;
        var getUserMedia = nav.mediaDevices && nav.mediaDevices.getUserMedia
            ? nav.mediaDevices.getUserMedia.bind(nav.mediaDevices)
            : null;

        if (!getUserMedia) {
            this.errorMsg = 'This browser cannot record video. Please use a recent Chrome, Edge or Firefox. ' +
                            'Camera access also needs the page to be on localhost or https.';
            return;
        }

        var constraints: any = {
            video: cameraId ? { deviceId: { exact: cameraId } } : true,
            audio: micId ? { deviceId: { exact: micId } } : true
        };

        getUserMedia(constraints).then(
            (stream: any) => {
                this.zone.run(() => {
                    this.mediaStream = stream;
                    this.streamAttached = false;
                    this.errorMsg = '';
                    this.permissionBlocked = false;
                    this.watchStream(stream);
                    this.listDevices();

                    /* Switching device rebuilds the stream, so the old meter
                       is torn down first - otherwise it would keep reading
                       the microphone that has just been released. */
                    this.stopMicMeter();
                    this.startMicMeter();

                    this.welcome();
                    if (this.state === 'device') {
                        this.announceSoon(() => this.state === 'device' && this.deviceWorking
                            ? 'Your camera and microphone are working. Press Continue Interview when you are ready.' : '', 300);
                    }
                });
            },
            (err: any) => {
                this.zone.run(() => {
                    // Separated because the remedies differ: a refusal needs
                    // the browser's site settings changed, a missing device
                    // needs hardware.
                    var name = err && err.name ? err.name : '';
                    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
                        this.errorMsg = 'Camera and microphone access was blocked. Allow it for this site ' +
                                        '(the icon at the left of the address bar), then press Grant Access again.';
                    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
                        this.errorMsg = 'No camera or microphone was found. Please connect one and try again.';
                    } else {
                        this.errorMsg = 'Failed to access camera: ' +
                                        (err && err.message ? err.message : 'unknown error');
                    }
                });
            });
    }

    /* Device labels are only populated once permission has been granted, which
       is why this runs after the stream opens rather than on load. */
    private listDevices() {
        var nav: any = navigator;
        if (!nav.mediaDevices || !nav.mediaDevices.enumerateDevices) { return; }

        nav.mediaDevices.enumerateDevices().then((devices: any[]) => {
            this.zone.run(() => {
                this.cameras = devices.filter(d => d.kind === 'videoinput');
                this.mics = devices.filter(d => d.kind === 'audioinput');
                this.speakers = devices.filter(d => d.kind === 'audiooutput');

                /* Only Chromium enumerates outputs and implements setSinkId.
                   Firefox and Safari report none, and the applicant there can
                   only use the system default - so the picker is hidden rather
                   than shown empty and broken. The test tone still works. */
                this.speakerSupported = this.speakers.length > 0;
            });
        }, () => { /* listing is a convenience; the stream already works */ });
    }

    /* ---- the device test --------------------------------------------------- */

    /* A live level meter off the microphone track already open for the
       interview - no second getUserMedia, which would prompt again on some
       browsers and can fail outright while the first stream holds the device.

       Runs on a timer outside Angular and only re-enters the zone when the
       rounded value actually changes: at 10fps an unconditional zone.run would
       trigger change detection across the whole page for the entire sitting. */
    private startMicMeter() {
        if (!this.mediaStream || this.analyser) { return; }

        var Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!Ctx) { return; }

        try {
            this.audioCtx = new Ctx();
            var source = this.audioCtx.createMediaStreamSource(this.mediaStream);
            this.analyser = this.audioCtx.createAnalyser();
            this.analyser.fftSize = 512;
            source.connect(this.analyser);
        } catch (e) {
            this.analyser = null;
            return;
        }

        var buffer = new Uint8Array(this.analyser.frequencyBinCount);
        var self = this;

        this.zone.runOutsideAngular(function () {
            self.meterTimer = setInterval(function () {
                if (!self.analyser) { return; }
                self.analyser.getByteTimeDomainData(buffer);

                /* Peak deviation from the 128 centre line, as a percentage.
                   Scaled by 2.2 so ordinary speech fills a useful part of the
                   meter rather than creeping along the bottom. */
                var peak = 0;
                for (var i = 0; i < buffer.length; i++) {
                    var d = Math.abs(buffer[i] - 128);
                    if (d > peak) { peak = d; }
                }
                var level = Math.min(100, Math.round((peak / 128) * 100 * 2.2));

                if (level !== self.micLevel) {
                    self.zone.run(function () {
                        self.micLevel = level;
                        /* Not the interviewer's voice coming back out of the
                           speakers: that proves nothing about the candidate. */
                        if (level > 12 && !self.voiceSpeaking && Date.now() - self.voiceEndedAt > 900) {
                            self.micSeenSound = true;
                        }
                    });
                }
            }, 100);
        });
    }

    private stopMicMeter() {
        if (this.meterTimer) { clearInterval(this.meterTimer); this.meterTimer = null; }
        this.analyser = null;
        if (this.audioCtx && this.audioCtx.close) {
            try { this.audioCtx.close(); } catch (e) { /* already closed */ }
        }
        this.audioCtx = null;
    }

    /* With the voice on, the test is the voice itself, through the output it
       will really use. Speech always plays on the system's default speaker -
       no browser lets a page choose another for it - which is why the speaker
       picker is hidden while the voice is on. */
    testSound() {
        this.voice.prime();
        if (!this.voice.on) { this.testSpeaker(); return; }
        this.speakerTested = true;
        this.voice.say('This is the voice that will read your questions. If you can hear me clearly, your speaker is working.');
    }

    /* A short tone rather than an audio file: nothing to ship, nothing to
       fail to load, and it routes through the chosen output device so the
       applicant hears whether their pick is the right one. */
    testSpeaker() {
        var Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!Ctx) { this.speakerTested = true; return; }

        try {
            var ctx = new Ctx();
            var osc = ctx.createOscillator();
            var gain = ctx.createGain();

            osc.type = 'sine';
            osc.frequency.value = 528;

            /* Ramped, not switched: an abrupt start and stop on a sine wave
               produces an audible click on most hardware. */
            gain.gain.setValueAtTime(0.0001, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.2, ctx.currentTime + 0.05);
            gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.75);

            osc.connect(gain);
            gain.connect(ctx.destination);

            /* Route to the chosen speaker where the browser allows it. */
            var dest: any = ctx.destination;
            if (this.selectedSpeakerId && dest.setSinkId) {
                dest.setSinkId(this.selectedSpeakerId).catch(function () { /* default output */ });
            }

            osc.start();
            osc.stop(ctx.currentTime + 0.8);
            osc.onended = function () { try { ctx.close(); } catch (e) { /* closed */ } };
        } catch (e) {
            /* The tone is a convenience; a browser that refuses it must not
               stand between the applicant and their interview. */
        }

        this.speakerTested = true;
    }

    /* True once camera, microphone and speaker have each been seen working.
       Deliberately NOT a gate on starting - see the template. */
    get devicesChecked(): boolean {
        return !!this.mediaStream && this.micSeenSound && this.speakerTested;
    }

    private releaseCamera() {
        /* Stopping our own tracks fires no 'ended', but the stream is
           forgotten first anyway, so nothing from it is acted on. */
        this.watchedStream = null;
        this.micMuted = false;
        if (this.mediaStream && this.mediaStream.getTracks) {
            var tracks = this.mediaStream.getTracks();
            for (var i = 0; i < tracks.length; i++) { tracks[i].stop(); }
        }
        this.mediaStream = null;
        this.streamAttached = false;
    }

    /* ---- losing the camera or microphone ---------------------------------- */

    /* Listens to the stream's own tracks. 'ended' is the browser saying the
       device is gone - unplugged, or permission withdrawn. 'mute' is the
       microphone still there but silenced. Events from a stream that has
       since been replaced are ignored. */
    private watchStream(stream: any) {
        this.watchedStream = stream;
        this.micMuted = false;
        if (!stream || !stream.getTracks) { return; }

        var self = this;
        var tracks = stream.getTracks();
        for (var i = 0; i < tracks.length; i++) {
            (function (track: any) {
                track.addEventListener('ended', function () {
                    if (self.watchedStream !== stream) { return; }
                    self.zone.run(function () {
                        self.onTrackEnded(track.kind === 'video' ? 'camera' : 'microphone');
                    });
                });
                if (track.kind === 'audio') {
                    track.addEventListener('mute', function () {
                        if (self.watchedStream !== stream) { return; }
                        self.timeline.on('mic');
                        self.zone.run(function () {
                            self.micMuted = true;
                            /* It can flicker, so only once it has lasted. */
                            self.announceSoon(() => self.micMuted && self.live
                                ? 'I can\'t hear you. Your microphone seems to be muted.' : '', 1200);
                        });
                    });
                    track.addEventListener('unmute', function () {
                        if (self.watchedStream !== stream) { return; }
                        self.timeline.off('mic');
                        self.zone.run(function () { self.micMuted = false; });
                    });
                    if (track.muted) { self.micMuted = true; }
                }
            })(tracks[i]);
        }
    }

    private onTrackEnded(kind: string) {
        /* Before the interview, or while already on the device screen: just
           drop the dead stream. The camera veil (or the device screen) asks
           for it again, and the message says why. */
        if (!this.interviewRunning || this.state === 'device') {
            this.releaseCamera();
            this.stopMicMeter();
            this.errorMsg = kind === 'camera'
                ? 'Your camera was disconnected. Reconnect it, then try again.'
                : 'Your microphone was disconnected. Reconnect it, then try again.';
            this.announce(this.errorMsg);
            return;
        }

        this.onDeviceLost(kind);

        /* Withdrawing permission also ends the tracks, and looks exactly like
           an unplug from here. The permission itself says which it was, and
           the two need different instructions. */
        var self = this;
        this.queryPermissionDenied().then(function (denied) {
            if (denied && self.deviceLost) { self.zone.run(function () { self.deviceLost = 'permission'; }); }
        });
    }

    /* The device is gone mid-interview. Mid-answer, the recording stops and
       is kept as the answer (the recorder's onstop uploads it as usual);
       the next question waits behind the device screen (goReadyOrDevice). */
    private onDeviceLost(kind: string) {
        if (this.deviceLost) { return; }

        /* Answering, not still listening to the question: only an answer
           under way is kept. */
        var wasRecording = this.state === 'recording' && !this.reading;
        var q = this.currentQuestion;

        this.deviceLost = kind;
        this.deviceLostAt = Date.now();
        this.deviceLostWhileRecording = wasRecording;
        this.cancelLeadIn();

        this.api.reportDeviceIssue(this.token, this.access.AttemptId, {
            attemptQuestionId: q ? q.AttemptQuestionId : 0,
            kind: kind,
            restored: false,
            whileRecording: wasRecording,
            secondsIntoAnswer: wasRecording ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
            pausedSeconds: 0
        }).subscribe(() => { }, err => { if (this.isSuperseded(err)) { this.supersede(); } });

        if (wasRecording) {
            this.stopRecording();
        } else if (this.state === 'recording') {
            /* Still on the question being read: nothing answered, nothing
               kept, and the same question is asked again afterwards. */
            this.abandonTake();
            this.enterDevicePause();
        } else if (this.state === 'ready') {
            this.enterDevicePause();
        }
        /* 'uploading' and 'offline' carry on: the answer in hand is still
           delivered, and the pause follows once it is stored. */
    }

    private enterDevicePause() {
        this.cancelLeadIn();
        this.stopObservers();
        this.releaseCamera();
        this.stopMicMeter();
        /* The level meter has to prove the NEW microphone, not remember the
           old one from the device test. */
        this.micSeenSound = false;
        this.errorMsg = '';
        this.state = 'device';
        this.listDevices();
        /* A moment later, because whether it was unplugged or had its
           permission withdrawn is only known just after the event. */
        this.announceSoon(() => this.state !== 'device' || this.deviceWorking ? ''
            : this.deviceTitle + '. Your answers so far are saved. '
                + (this.deviceLost === 'permission'
                    ? 'Please allow access again, then press Reconnect.'
                    : 'Please reconnect it, then press Reconnect.'), 500);
    }

    /* The device screen's button. Straight from a click, because a revoked
       permission can only be asked for again inside one (see grantAccess).
       A device picked earlier that has since gone is not insisted on. */
    reconnectDevice() {
        this.errorMsg = '';
        this.voice.prime();
        this.releaseCamera();
        this.stopMicMeter();
        var cam = this.hasDevice(this.cameras, this.selectedCameraId) ? this.selectedCameraId : null;
        var mic = this.hasDevice(this.mics, this.selectedMicId) ? this.selectedMicId : null;
        if (!cam) { this.selectedCameraId = ''; }
        if (!mic) { this.selectedMicId = ''; }
        this.openStream(cam, mic);
    }

    private hasDevice(list: any[], id: string): boolean {
        if (!id) { return false; }
        for (var i = 0; i < list.length; i++) { if (list[i].deviceId === id) { return true; } }
        return false;
    }

    /* A camera and a microphone that are both actually live. */
    get deviceWorking(): boolean {
        if (!this.mediaStream || !this.mediaStream.getTracks) { return false; }
        var tracks = this.mediaStream.getTracks();
        var video = false, audio = false;
        for (var i = 0; i < tracks.length; i++) {
            if (tracks[i].readyState !== 'live') { continue; }
            if (tracks[i].kind === 'video') { video = true; }
            if (tracks[i].kind === 'audio') { audio = true; }
        }
        return video && audio;
    }

    /* Back to the interview, on the NEXT question - the interrupted one was
       kept as answered. The question waits behind its START button rather
       than a countdown: someone who has just been fixing a cable should not
       be dropped straight into a recording. */
    resumeAfterDevice() {
        if (!this.deviceWorking || this.state !== 'device') { return; }

        var paused = Math.max(0, Math.round((Date.now() - this.deviceLostAt) / 1000));
        var q = this.currentQuestion;
        this.api.reportDeviceIssue(this.token, this.access.AttemptId, {
            attemptQuestionId: q ? q.AttemptQuestionId : 0,
            kind: this.deviceLost,
            restored: true,
            whileRecording: false,
            secondsIntoAnswer: 0,
            pausedSeconds: paused
        }).subscribe(() => { }, err => { if (this.isSuperseded(err)) { this.supersede(); } });

        this.deviceLost = '';
        this.deviceLostWhileRecording = false;
        this.stopMicMeter();
        this.errorMsg = '';
        this.notice = '';

        /* Off the device screen and straight into a dropped connection is
           still a dropped connection. */
        if (!navigator.onLine) { this.goOffline(); return; }
        this.state = 'ready';
        this.announce('Thank you. Press ' + this.startLabel + ' when you are ready for the next question.');
    }

    get deviceTitle(): string {
        if (this.deviceLost === 'permission') { return 'Camera or microphone access was turned off'; }
        if (this.deviceLost === 'microphone') { return 'Your microphone was disconnected'; }
        return 'Your camera was disconnected';
    }

    /* Whether the browser already says camera or microphone is blocked for
       this site. Resolves false wherever it cannot tell - Firefox and older
       Safari do not answer for camera or microphone. */
    private queryPermissionDenied(): Promise<boolean> {
        var nav: any = navigator;
        if (!nav.permissions || !nav.permissions.query) { return Promise.resolve(false); }
        var ask = function (name: string): Promise<boolean> {
            return nav.permissions.query({ name: name }).then(
                function (s: any) { return !!s && s.state === 'denied'; },
                function () { return false; });
        };
        return Promise.all([ask('camera'), ask('microphone')]).then(
            function (r: boolean[]) { return r[0] || r[1]; },
            function () { return false; });
    }

    /* Before the camera is asked for: is it already blocked? */
    private checkPermissionBlocked() {
        var self = this;
        this.queryPermissionDenied().then(function (denied) {
            self.zone.run(function () { self.permissionBlocked = denied && !self.mediaStream; });
        });
    }

    /* While the interview runs: device plugged in or out (refreshes the
       pickers), and the permission itself changing. Chrome also ends the
       tracks when permission is withdrawn; whichever arrives first starts
       the pause, and the permission wording wins. */
    private startDeviceWatch() {
        this.stopDeviceWatch();
        this.deviceWatchOn = true;
        var self = this;
        var nav: any = navigator;

        if (nav.mediaDevices && nav.mediaDevices.addEventListener) {
            this.deviceChangeHandler = function () { self.zone.run(function () { self.listDevices(); }); };
            nav.mediaDevices.addEventListener('devicechange', this.deviceChangeHandler);
        }

        if (nav.permissions && nav.permissions.query) {
            ['camera', 'microphone'].forEach(function (name) {
                nav.permissions.query({ name: name }).then(function (status: any) {
                    /* The answer can arrive after the watch was stopped. */
                    if (!status || !self.deviceWatchOn) { return; }
                    status.onchange = function () {
                        if (status.state !== 'denied') { return; }
                        self.zone.run(function () {
                            if (self.deviceLost) { self.deviceLost = 'permission'; return; }
                            if (self.interviewRunning && self.state !== 'device') { self.onDeviceLost('permission'); }
                        });
                    };
                    self.permissionStatuses.push(status);
                }, function () { /* not answerable in this browser */ });
            });
        }
    }

    private stopDeviceWatch() {
        this.deviceWatchOn = false;
        var nav: any = navigator;
        if (this.deviceChangeHandler && nav.mediaDevices && nav.mediaDevices.removeEventListener) {
            nav.mediaDevices.removeEventListener('devicechange', this.deviceChangeHandler);
        }
        this.deviceChangeHandler = null;
        for (var i = 0; i < this.permissionStatuses.length; i++) {
            try { this.permissionStatuses[i].onchange = null; } catch (e) { /* gone */ }
        }
        this.permissionStatuses = [];
    }

    /* ---- starting ---------------------------------------------------------- */

    get canStart(): boolean {
        return !!this.mediaStream && this.agreeConsent && this.state === 'consent' && !this.cameraBlocked;
    }

    /* Consent is recorded only once we know a camera actually exists. Consent
       stored for a sitting that can never record anything is misleading
       evidence, not useful evidence. */
    beginInterview() {
        if (!this.canStart) { return; }

        /* Full screen has to be asked for here, inside the click: a browser
           refuses it from anything that is not the candidate's own action. */
        this.guard.enterFullscreen().then((ok) => {
            this.zone.run(() => { this.onLayoutChanged(); });
        });

        this.state = 'arming';
        this.hush();
        this.voice.prime();
        var self = this;
        var attemptId = this.access.AttemptId;

        /* THIS press is the start of the interview, not the click on the
           email link that got them here. StartInterview moves the attempt
           from Waiting to InProgress, which is what HR's screen reads - and
           it has to come FIRST, because every other call in this room is
           refused unless the attempt is already InProgress. */
        this.api.startInterview(this.token, attemptId).subscribe(
            function () { self.claimSession(attemptId); },
            function (err) { self.fail(self.messageFrom(err, 'The interview could not be started.')); });
    }

    /* ---- one active tab, and tab switching -------------------------------- */

    /* Before consent is recorded, because recording consent is a write and
       writes from a tab that does not hold the interview are refused. On a
       resume this is also the moment this tab takes over from any other. */
    private claimSession(attemptId: number) {
        this.closedPageSession(attemptId).then(gone => this.claimAs(attemptId, gone));
    }

    /* The session of an earlier page in THIS browser that had the interview
       and is no longer open, or null. A closing page tells the server it is
       leaving, but a browser that is shut down (or crashes) usually takes that
       message with it, and the candidate coming straight back was then shown to
       HR as a second copy. So the last holder in this browser is remembered,
       and if no open page holds the interview's lock any more, it is gone. */
    private closedPageSession(attemptId: number): Promise<string | null> {
        var last: string | null = null;
        try { last = window.localStorage.getItem(this.holderKey(attemptId)); } catch (e) { /* storage blocked */ }
        var locks: any = (navigator as any).locks;
        if (!last || last === this.api.roomSessionId || !locks || !locks.query) { return Promise.resolve(null); }

        var name = this.holderKey(attemptId);
        return locks.query().then(function (state: any) {
            var held = (state && state.held) || [];
            return held.some(function (l: any) { return l.name === name; }) ? null : last;
        }, function () { return null; });
    }

    /* Held for as long as this page runs the interview. The browser lets go
       of it by itself when the page is gone, however it went. */
    private releaseHolderLock: (() => void) | null = null;

    private holdInterview(attemptId: number) {
        try { window.localStorage.setItem(this.holderKey(attemptId), this.api.roomSessionId); } catch (e) { /* storage blocked */ }
        var locks: any = (navigator as any).locks;
        if (!locks || !locks.request || this.releaseHolderLock) { return; }

        /* "shared", so taking over from another tab never waits for it. */
        var kept = new Promise<void>(resolve => { this.releaseHolderLock = resolve; });
        try {
            locks.request(this.holderKey(attemptId), { mode: 'shared' }, function () { return kept; })
                .catch(function () { /* not available: the server's own check still applies */ });
        } catch (e) { /* as above */ }
    }

    private holderKey(attemptId: number): string { return 'ai-screening-holder-' + attemptId; }

    private claimAs(attemptId: number, closedSession: string | null) {
        this.api.claimRoomSession(this.token, attemptId, closedSession).subscribe(
            () => {
                this.startGuards(attemptId);
                this.recordConsents(attemptId);
            },
            err => {
                /* 404: an API from before the one-tab rule. The interview must
                   still work, so carry on unguarded rather than stop dead -
                   which is exactly what happened when this was a hard fail. */
                if (err && err.status === 404) {
                    this.recordConsents(attemptId);
                    return;
                }
                this.fail(this.messageFrom(err, 'The interview could not be opened here.'));
            });
    }

    /* Same-browser tabs talk to each other directly, which is instant.
       Opened as soon as the page has the interview, so that:
         - a tab still on the consent screen hears when another tab starts;
         - a newly opened tab can ask "is anyone running this?" (hello) and
           a tab that is running it answers (claimed).
       Absent on old Safari; the server check and heartbeat cover that. */
    private openChannel(attemptId: number) {
        var BC = (window as any).BroadcastChannel;
        if (!BC || this.channel) { return; }

        var self = this;
        try {
            this.channel = new BC('ai-screening-room-' + attemptId);
            this.channel.onmessage = function (e: any) {
                var msg = e && e.data;
                if (!msg || msg.session === self.api.roomSessionId) { return; }

                /* Only "claimed" is acted on. A newly opened page no longer
                   asks who is running the interview (it used to, and the
                   answer stopped it dead): it carries on, and the older page
                   hears about it here when the new one starts. */
                if (msg.type === 'claimed') {
                    self.zone.run(function () { self.onClaimedElsewhere(); });
                }
            };
        } catch (e) { this.channel = null; }
    }

    /* Another tab in this browser is (now) running the interview. If this tab
       was running it, it has been replaced. If it had not started yet, it is
       told before it asks for the camera - and can still choose to continue
       here, which takes the interview over in the normal way. */
    private onClaimedElsewhere() {
        if (this.holdsSession) { this.supersede(); return; }
        if (this.state === 'consent' || this.state === 'loading') {
            if (this.state === 'consent') { this.releaseCamera(); this.stopMicMeter(); }
            this.hush();
            this.pendingResume = true;
            this.state = 'superseded';
        }
    }

    private startGuards(attemptId: number) {
        this.stopHeartbeatAndVisibility();
        var self = this;

        this.holdsSession = true;
        this.holdInterview(attemptId);
        this.openChannel(attemptId);
        if (this.channel) {
            try { this.channel.postMessage({ type: 'claimed', session: this.api.roomSessionId }); } catch (e) { /* closed */ }
        }

        /* Covers another browser or device. A failed check is ignored: a
           dropped connection is not a takeover, and the next write would be
           refused anyway if it were. */
        this.heartbeatHandle = setInterval(function () {
            self.api.roomHeartbeat(self.token, attemptId).subscribe(
                function (r) {
                    if (r && r.Active === false) { self.zone.run(function () { self.supersede(); }); }
                },
                function () { /* offline or expired - not a takeover */ });
        }, this.heartbeatMs);

        this.visibilityHandler = function () {
            self.zone.run(function () { self.onVisibilityChange(); });
        };
        document.addEventListener('visibilitychange', this.visibilityHandler);

        this.guard.start();
        this.onLayoutChanged();
        this.reportSecondScreen();
    }

    private stopHeartbeatAndVisibility() {
        if (this.heartbeatHandle) { clearInterval(this.heartbeatHandle); this.heartbeatHandle = null; }
        if (this.visibilityHandler) {
            document.removeEventListener('visibilitychange', this.visibilityHandler);
            this.visibilityHandler = null;
        }
    }

    private stopGuards() {
        this.stopHeartbeatAndVisibility();
        /* Report a layout lapse still open, then let go of full screen: the
           interview is over (or paused elsewhere) and nobody should be left
           stuck in it. */
        this.flushLayoutLapse();
        this.guard.stop();
        this.guard.exitFullscreen();
        this.holdsSession = false;
        if (this.releaseHolderLock) { this.releaseHolderLock(); this.releaseHolderLock = null; }
        if (this.channel) { try { this.channel.close(); } catch (e) { /* closed */ } this.channel = null; }
        this.stopConnectionWatch();
    }

    /* Only while the interview is actually running: hiding the tab on the
       consent screen or after submitting is nobody's business. */
    private get interviewRunning(): boolean {
        return this.state === 'ready' || this.state === 'recording' || this.state === 'uploading'
            || this.state === 'offline' || this.state === 'device';
    }

    private onVisibilityChange() {
        if (document.hidden) {
            if (!this.interviewRunning) { return; }
            this.hiddenAt = Date.now();
            this.hiddenWhileRecording = this.state === 'recording' && !this.reading;
            this.timeline.on('tab');
            this.hiddenQuestionId = this.currentQuestion ? this.currentQuestion.AttemptQuestionId : 0;
            return;
        }

        this.timeline.off('tab');
        if (!this.hiddenAt) { return; }
        var away = Math.round((Date.now() - this.hiddenAt) / 1000);
        this.hiddenAt = 0;

        /* Under a second is a flicker - a notification, the OS switcher -
           not leaving the interview. */
        if (away < 1 || !this.interviewRunning) { return; }

        this.tabSwitchCount++;
        this.tabWarning = this.tabSwitchCount === 1
            ? 'You left the interview page. Please stay on this page until you finish — this has been noted for the hiring team.'
            : 'You left the interview page again (' + this.tabSwitchCount + ' times). Each time is shared with the hiring team.';

        this.announce('Please stay on the interview page until you finish.');

        /* Fire and forget, like the metrics: losing this report must never
           cost the candidate their interview. A takeover is the exception. */
        this.api.reportTabSwitch(this.token, this.access.AttemptId, this.hiddenQuestionId,
                                 away, this.hiddenWhileRecording).subscribe(
            () => { },
            err => { if (this.isSuperseded(err)) { this.supersede(); } });
    }

    /* ---- the interview window (window-guard.ts) ----------------------------- */

    /* Back in the interview window after working in another one. Under a
       second is a notification or the OS switcher, as with the tab check. */
    private onWindowFocusReturned(awayMs: number) {
        /* Not on the camera/microphone screen: fixing a device can mean the
           system settings, which is what they were asked to do. */
        if (!this.interviewRunning || this.state === 'device') { return; }
        var away = Math.round(awayMs / 1000);
        if (away < 1) { return; }
        this.timeline.span('window', Date.now() - awayMs, Date.now());

        this.focusLossCount++;
        this.tabWarning = this.focusLossCount === 1
            ? 'You used another window. Please stay on the interview until you finish — this has been noted for the hiring team.'
            : 'You used another window again (' + this.focusLossCount + ' times). Each time is shared with the hiring team.';
        this.announce('Please stay on the interview until you finish.');

        this.sendWindowEvent('focus', away,
            this.state === 'recording' && !this.reading,
            this.currentQuestion ? this.currentQuestion.AttemptQuestionId : 0);
    }

    /* Full screen or the window size changed. Times each lapse from when the
       layout went wrong to when it came back. */
    private onLayoutChanged() {
        var ok = this.guard.layoutOk;
        /* Not counted on the camera/microphone screen either (see
           onWindowFocusReturned); a lapse already open is closed off. The
           next question still waits for full screen. */
        if (!this.interviewRunning || this.state === 'device') {
            if (ok && this.layoutLostAt) { this.timeline.off('layout'); this.flushLayoutLapse(); }
            this.layoutOk = ok;
            return;
        }

        if (!ok && this.layoutOk) {
            this.layoutLostAt = Date.now();
            this.layoutLostKind = this.guard.fullscreenRequired ? 'fullscreen' : 'window';
            this.layoutLostWhileRecording = this.state === 'recording' && !this.reading;
            this.timeline.on('layout');
            this.layoutLostQuestionId = this.currentQuestion ? this.currentQuestion.AttemptQuestionId : 0;
            this.layoutLostPercent = this.guard.windowPercent;
            this.announce(this.guard.fullscreenRequired
                ? 'Please return to full screen to continue the interview.'
                : 'Please make the interview window fill your screen.');
        } else if (ok && !this.layoutOk) {
            this.timeline.off('layout');
            this.flushLayoutLapse();
        }
        this.layoutOk = ok;
    }

    private flushLayoutLapse() {
        if (!this.layoutLostAt) { return; }
        var away = Math.round((Date.now() - this.layoutLostAt) / 1000);
        this.layoutLostAt = 0;
        if (away < 1) { return; }
        this.sendWindowEvent(this.layoutLostKind, away, this.layoutLostWhileRecording,
                             this.layoutLostQuestionId,
                             this.layoutLostKind === 'window' ? this.layoutLostPercent : undefined);
    }

    /* Once per sitting, and only where the browser actually says so. */
    private reportSecondScreen() {
        if (this.secondScreenReported || this.guard.secondScreen !== true) { return; }
        this.secondScreenReported = true;
        this.sendWindowEvent('display', 0, false, 0);
    }

    /* The FULL SCREEN button on the alert. A click, so the browser allows it. */
    returnToFullscreen() {
        this.guard.enterFullscreen().then(() => {
            this.zone.run(() => { this.onLayoutChanged(); });
        });
    }

    /* Fire and forget, like the tab switch: losing a report must never cost
       the candidate their interview. */
    private sendWindowEvent(kind: string, awaySeconds: number, whileRecording: boolean,
                            attemptQuestionId: number, windowPercent?: number) {
        if (!this.access) { return; }
        this.api.reportWindowEvent(this.token, this.access.AttemptId, {
            kind: kind, attemptQuestionId: attemptQuestionId, awaySeconds: awaySeconds,
            whileRecording: whileRecording, windowPercent: windowPercent
        }).subscribe(
            () => { },
            err => { if (this.isSuperseded(err)) { this.supersede(); } });
    }

    private isSuperseded(err: any): boolean {
        return !!err && err.status === 409 && !!err.error && err.error.code === 'SessionSuperseded';
    }

    /* Another tab or device has the interview now. Stop everything here,
       without uploading what was being recorded, and say so plainly. */
    private supersede() {
        if (this.state === 'superseded' || this.state === 'done') { return; }

        this.discardRecording = true;
        /* In-flight sends stop, but a pending answer stays in IndexedDB:
           continuing here later reloads the page, which delivers it. */
        this.abortTransfers();
        this.pending = null;
        this.pendingFinish = false;
        this.deviceLost = '';
        this.stopTicking();
        this.clearReading();
        this.cancelLeadIn();
        this.stopMicMeter();
        this.stopObservers();
        if (this.recorder && this.state === 'recording') {
            try { this.recorder.stop(); } catch (e) { /* already stopped */ }
        }
        this.releaseCamera();
        this.stopGuards();
        this.chunks = [];
        this.errorMsg = '';
        this.tabWarning = '';
        this.pendingResume = false;
        this.hush();
        this.state = 'superseded';
    }

    /* A fresh page load is a fresh room session, and takes the interview
       back through the normal resume path: camera, START, claim. */
    continueHere() {
        if (this.pendingResume) {
            this.pendingResume = false;
            this.notice = '';
            if (this.access && this.access.HasStarted) {
                this.state = 'loading';
                this.loadResume();
            } else {
                this.state = 'consent';
            }
            return;
        }
        window.location.reload();
    }

    private recordConsents(attemptId: number) {
        /* From here on the interview is running, so a dropped connection
           matters and leaving the page loses work. */
        this.startConnectionWatch();

        /* One at a time rather than in parallel: the rows are append-only
           evidence and a failure part-way should leave a coherent trail. */
        this.api.recordConsent(this.token, attemptId, 'Terms', true, this.policyVersion).subscribe(
            () => {
                this.api.recordConsent(this.token, attemptId, 'Recording', true, this.policyVersion).subscribe(
                    consentState => {
                        if (consentState && !consentState.MayRecord) {
                            this.fail('Consent could not be recorded. Please contact HR.');
                            return;
                        }
                        /* The test is over once the interview starts, and the
                           meter would otherwise keep sampling the microphone
                           for the whole sitting for nothing. */
                        this.stopMicMeter();
                        this.notice = '';
                        this.enterRoom();
                    },
                    err => this.consentFailed(err));
            },
            err => this.consentFailed(err));
    }

    private consentFailed(err: any) {
        if (this.isSuperseded(err)) { this.supersede(); return; }
        this.fail(this.messageFrom(err, 'Consent could not be recorded.'));
    }

    /* ---- recording -------------------------------------------------------- */

    get currentQuestion(): ScreeningQuestion {
        return this.questions[this.currentIndex] || null;
    }

    startRecording(opening?: string) {
        if (this.state !== 'ready' || !this.mediaStream) { return; }
        this.cancelLeadIn();
        /* Nothing of the interviewer's may run into the answer. */
        this.hush();

        var q = this.currentQuestion;
        if (!q) { return; }

        this.chunks = [];
        this.errorMsg = '';
        this.silenceNotice = '';
        this.answerTimeline = null;

        /* Ask the browser what it can actually produce rather than assuming.
           An empty string means "no opinion" - we hand MediaRecorder no
           mimeType at all and take whatever it gives us, which is the right
           behaviour on a browser too old to answer the question. */
        this.recordingMime = this.pickRecordingMime();

        /* Asked for explicitly: left to itself Chrome records at 2.5 Mbps,
           about 19 MB a minute. The server keeps answers at 640 wide, which
           1 Mbps covers, so this costs nothing HR would see and uploads in
           well under half the time. */
        var options: any = { videoBitsPerSecond: 1000000, audioBitsPerSecond: 64000 };
        if (this.recordingMime) { options.mimeType = this.recordingMime; }

        try {
            this.recorder = new MediaRecorder(this.mediaStream, options);
        } catch (e) {
            /* A browser can advertise a type and still refuse it. Falling
               back to no options is better than failing the interview. */
            try {
                this.recordingMime = '';
                this.recorder = new MediaRecorder(this.mediaStream);
            } catch (e2) {
                this.errorMsg = 'This browser cannot record video. Please use a recent Chrome, Edge, Firefox or Safari.';
                return;
            }
        }

        /* Each piece also goes to disk as it arrives, so a refresh or a
           closed tab mid-answer still leaves the answer up to the last
           second (pending-answers.ts). Writes are chained, so the pieces
           land in order and after the clear-out of any earlier take. */
        var mime = this.effectiveMime;
        var chunkBase = {
            key: pendingKey(this.access.AttemptId, q.AttemptQuestionId),
            attemptId: this.access.AttemptId,
            attemptQuestionId: q.AttemptQuestionId,
            startedAt: Date.now(),
            fileName: 'answer-' + q.AttemptQuestionId + this.extensionFor(mime),
            mime: mime
        };
        var seq = 0;
        this.chunkWrites = this.chunkWrites.then(function () { return clearRecordingChunks(chunkBase.key); });

        this.recorder.ondataavailable = (e: any) => {
            if (!e.data || e.data.size <= 0) { return; }
            this.chunks.push(e.data);
            if (this.discardRecording || this.abandoning) { return; }

            var chunk: RecordingChunk = {
                key: chunkBase.key, seq: seq++, attemptId: chunkBase.attemptId,
                attemptQuestionId: chunkBase.attemptQuestionId, startedAt: chunkBase.startedAt,
                fileName: chunkBase.fileName, mime: chunkBase.mime, data: e.data, at: Date.now(),
                answering: !this.reading
            };
            this.chunkWrites = this.chunkWrites.then(function () { return appendRecordingChunk(chunk); });
        };

        /* Upload happens on stop, whether the applicant stopped early or the
           timer ran out - one path, so a timed-out answer is never lost. */
        this.recorder.onstop = () => {
            /* A tab that has been taken over must not upload its half answer
               on top of the tab that now holds the interview. */
            if (this.discardRecording) { this.chunks = []; return; }
            /* Dropped while the question was read (abandonTake). */
            if (this.abandoning) { this.abandoning = false; this.forgetTake(); return; }
            this.zone.run(() => {
                /* Stopped by the browser itself before any answer began:
                   treated the same way. */
                if (this.reading) {
                    this.clearReading();
                    this.stopTicking();
                    this.stopObservers();
                    this.answerTimeline = null;
                    this.forgetTake();
                    this.state = 'ready';
                    return;
                }
                /* The recorder can stop on its own - a browser stops it when
                   a device it records from goes away - without passing
                   through stopRecording. Tidy up here as well, so the
                   countdown and observers never outlive the answer. */
                this.stopTicking();
                this.stopObservers();
                this.silenceNotice = '';
                this.uploadCurrent();
            });
        };

        /* A piece every second rather than one at the end - see above. */
        this.recorder.start(1000);
        this.startedAt = Date.now();
        this.state = 'recording';

        /* Whatever is already the case at the start is on the timeline from
           second 0. */
        this.timeline.begin(this.startedAt);
        if (this.cameraBlocked) { this.timeline.on('camera'); }
        if (document.hidden) { this.timeline.on('tab'); }
        if (!this.layoutOk) { this.timeline.on('layout'); }
        if (this.micMuted) { this.timeline.on('mic'); }
        if (this.networkDown) { this.timeline.on('offline'); }

        /* Pieces should arrive every second. If none has, ask for one: some
           browsers are only slow to hand them over, and an answer must not be
           cut off for that. Only when asking brings nothing either is nothing
           being recorded, and they are told now, not after a long answer. */
        var started = this.recorder;
        var nothingYet = () => this.recorder === started && this.state === 'recording'
            && started.state === 'recording' && this.chunks.length === 0;
        setTimeout(() => {
            if (!nothingYet()) { return; }
            try { started.requestData(); } catch (e) { return; }
            setTimeout(() => { if (nothingYet()) { this.stopRecording(); } }, 4000);
        }, 6000);

        this.startObservers();

        /* The clock is not running yet: it starts once the question has been
           read (endReading). A limit of 0 - or a missing one - means the
           applicant answers for as long as they need; no countdown is
           started then, so nothing can cut them off mid-sentence. */
        this.secondsLeft = q.TimeLimitSeconds > 0 ? q.TimeLimitSeconds : 0;
        this.beginReading(opening || '');
    }

    /* Whether this answer is on the clock. Drives the countdown pill and the
       wording underneath the button. */
    get isTimed(): boolean {
        return !!this.currentQuestion && this.currentQuestion.TimeLimitSeconds > 0;
    }

    /* The last stretch of a timed answer. Not used on a limit so short that it
       would be showing for most of the answer. */
    readonly lowTimeSeconds = 10;
    get isTimeLow(): boolean {
        return this.state === 'recording' && this.isTimed
            && this.currentQuestion.TimeLimitSeconds >= this.lowTimeSeconds * 2
            && this.secondsLeft <= this.lowTimeSeconds;
    }

    /* On a question: the question / video / button layout. */
    get live(): boolean {
        return this.state === 'ready' || this.state === 'recording' || this.state === 'uploading';
    }

    /* Something the candidate needs to act on or know about right now. Lights
       the edge of the video along with the alert itself. */
    get needsAttention(): boolean {
        return this.isTimeLow || !!this.tabWarning
            || (this.live && this.cameraBlocked)
            || (this.live && !this.layoutOk)
            || (this.state === 'recording' && (!!this.silenceNotice || this.networkDown))
            || (this.live && (this.micMuted || !!this.errorMsg));
    }

    /* Long questions are set smaller, so the whole question is always visible
       without pushing the video or the button off the screen. */
    get questionSize(): string {
        var length = this.currentQuestion ? (this.currentQuestion.QuestionText || '').length : 0;
        return length > 320 ? 'air-question-xl' : length > 140 ? 'air-question-l' : '';
    }

    stopRecording() {
        if (this.state !== 'recording') { return; }
        /* Nothing has been answered yet: there is nothing to keep. */
        if (this.reading) { this.abandonTake(); return; }
        this.stopTicking();
        this.silenceNotice = '';
        this.hush();
        /* Observers stop BEFORE the recorder, so the summaries describe the
           answer and not the pause afterwards while the upload runs. */
        this.stopObservers();
        try { this.recorder.stop(); } catch (e) { /* already stopped */ }
    }

    private startTicking() {
        this.stopTicking();
        this.tickHandle = setInterval(() => {
            this.zone.run(() => {
                this.secondsLeft--;
                if (this.secondsLeft <= 0) { this.stopRecording(); return; }
            });
        }, 1000);
    }

    private stopTicking() {
        if (this.tickHandle) { clearInterval(this.tickHandle); this.tickHandle = null; }
    }

    /* ---- what the room observes ------------------------------------------- */

    /* Both observers are started together and neither is allowed to stop the
       interview. The pose model in particular has to be fetched from a CDN,
       so on a blocked or slow network it simply never becomes available -
       the applicant notices nothing, and the answer is recorded as always. */
    private startObservers() {
        var self = this;
        this.answerCamera = null;
        this.camera.beginCounting();

        this.speech.start(this.mediaStream, function () {
            /* The chime, with the on-screen line as its companion and its
               substitute for anyone with the volume down - which is why the
               notice shows either way rather than only when the sound fails.
               Not the voice: see announce(). */
            playSilenceCue();
            /* The prompt comes after 30 seconds of quiet, so that is when
               the silence began. */
            self.timeline.on('silence', Date.now() - 30000);
            self.zone.run(function () {
                self.silenceNotice = self.isLastQuestion
                    ? 'Still recording \u2014 carry on, or finish when you are done.'
                    : 'Still recording \u2014 carry on, or move to the next question when you are done.';
            });
        }, function () {
            /* They started talking again, so the prompt has done its job.
               Leaving it up would sit over the video for the rest of the
               answer, still telling someone who is mid-sentence that we are
               waiting for them. */
            self.timeline.off('silence');
            self.zone.run(function () { self.silenceNotice = ''; });
        });

        this.poseActive = false;
        var videoEl = this.preview && this.preview.nativeElement
            ? this.preview.nativeElement
            : null;

        this.pose.onState = function (st: string) {
            if (st === 'noface') { self.timeline.off('lookaway'); self.timeline.on('noface'); }
            else if (st === 'away') { self.timeline.off('noface'); self.timeline.on('lookaway'); }
            else { self.timeline.off('noface'); self.timeline.off('lookaway'); }
        };
        this.pose.start(videoEl).then(function (ok) {
            self.poseActive = ok;
        }, function () {
            self.poseActive = false;
        });
    }

    private stopObservers() {
        try { this.speech.stop(); } catch (e) { /* nothing to stop */ }
        try { this.pose.stop(); } catch (e) { /* nothing to stop */ }
        try {
            var cam = this.camera.endCounting();
            if (cam.sampleCount > 0) { this.answerCamera = cam; }
        } catch (e) { /* nothing counted */ }
        this.pose.onState = null;
        /* Only the first stop of an answer has a timeline to hand over; a
           later call must not wipe it before the metrics are sent. */
        var snap = this.timeline.finish(Date.now());
        if (snap) { this.answerTimeline = snap; }
    }

    /* Sends what was observed, after the answer itself is safely stored.

       ORDER MATTERS AND SO DOES NOT WAITING
       This is fired once the upload has succeeded, and the room advances
       without waiting for it. Metrics are a side-observation: an applicant
       must never be held on a question, or shown an error, because a
       stability score failed to save. Failures go to the console and
       nowhere else.

       Absent measurements are omitted rather than sent as zero. A browser
       that could not load the pose model reports its speech numbers alone,
       and HR sees a blank where the head data would be instead of a
       confident claim that nobody was ever facing the camera. */
    private sendMetrics(attemptQuestionId: number) {
        var speechSummary = this.speech.summary();
        var poseSummary = this.pose.summary();
        var hasPose = this.poseActive && this.pose.hasData;

        var metrics: any = {
            Source: hasPose ? 'browser-mediapipe' : 'browser',
            SampleCount: hasPose ? poseSummary.sampleCount : speechSummary.sampleCount,
            SpeakingPercent: speechSummary.speakingPercent,
            LongestSilenceSeconds: speechSummary.longestSilenceSeconds,
            SilenceAlertCount: speechSummary.silenceAlertCount
        };

        /* Measured, even if no face was ever found. The other pose figures
           mean nothing without a face, but "never saw a face" is itself the
           thing HR needs to know - leaving it out made a covered camera look
           like a browser that simply had no pose model. */
        if (!hasPose && this.poseActive && poseSummary.sampleCount > 0) {
            metrics.FaceVisiblePercent = poseSummary.faceVisiblePercent;
        }

        var cam = this.answerCamera;
        if (cam && cam.sampleCount > 0) {
            metrics.CameraBlockedPercent = cam.blockedPercent;
        }

        if (hasPose) {
            metrics.FaceVisiblePercent = poseSummary.faceVisiblePercent;
            metrics.StabilityScore = poseSummary.stabilityScore;
            metrics.LookAwayCount = poseSummary.lookAwayCount;
            metrics.LookAwaySeconds = poseSummary.lookAwaySeconds;
            metrics.MeanAbsYawDegrees = poseSummary.meanAbsYawDegrees;
            metrics.MeanAbsPitchDegrees = poseSummary.meanAbsPitchDegrees;
            metrics.MaxAbsYawDegrees = poseSummary.maxAbsYawDegrees;
            metrics.MaxAbsPitchDegrees = poseSummary.maxAbsPitchDegrees;
        }

        /* When things happened in the answer, for HR to skip to. */
        if (this.answerTimeline) {
            metrics.MetricsJson = JSON.stringify({ timeline: this.answerTimeline });
        }

        this.api.saveQuestionMetrics(this.token, this.access.AttemptId,
                                     attemptQuestionId, metrics)
            .subscribe(function () { /* recorded */ },
                       function () { /* see the comment above */ });
    }

    /* What this browser can actually produce.

       Chrome, Edge and Firefox give WebM; Safari, on both macOS and iOS,
       gives MP4 and cannot give WebM. Asking rather than assuming is the
       difference between an iPhone recording an interview and an iPhone
       producing a file nothing can play. */
    private pickRecordingMime(): string {
        var MR: any = (window as any).MediaRecorder;
        if (!MR || !MR.isTypeSupported) { return ''; }

        var candidates = [
            'video/webm;codecs=vp8,opus',
            'video/webm',
            'video/mp4;codecs=h264,aac',
            'video/mp4'
        ];

        for (var i = 0; i < candidates.length; i++) {
            try {
                if (MR.isTypeSupported(candidates[i])) { return candidates[i]; }
            } catch (e) { /* ask about the next one */ }
        }
        return '';
    }

    /* The container actually used, for the Blob and the file name. The
       recorder is the authority - it may have chosen something other than
       what was asked for - and only falls back to our pick, then to WebM. */
    private get effectiveMime(): string {
        if (this.recorder && this.recorder.mimeType) { return this.recorder.mimeType; }
        return this.recordingMime || 'video/webm';
    }

    private extensionFor(mime: string): string {
        return mime.indexOf('mp4') >= 0 ? '.mp4'
             : mime.indexOf('ogg') >= 0 ? '.ogg'
             : '.webm';
    }

    /* ---- upload ----------------------------------------------------------- */

    private uploadCurrent() {
        var q = this.currentQuestion;
        if (!q) { return; }

        var seconds = Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));

        /* The container the recorder actually used, not an assumption.
           Labelling a Safari MP4 as WebM would store a file that HR's player
           refuses, and the mislabelling would only surface weeks later when
           somebody tried to watch it. */
        var mime = this.effectiveMime;
        var blob = new Blob(this.chunks, { type: mime });
        var fileName = 'answer-' + q.AttemptQuestionId + this.extensionFor(mime);
        this.chunks = [];

        /* The one case with nothing to keep: the recorder produced no video at
           all, so the question has not been answered. */
        if (blob.size === 0) {
            this.state = 'ready';
            this.errorMsg = 'Your camera did not record anything. Please start this answer again.';
            this.announce(this.errorMsg);
            return;
        }

        /* Kept until the server confirms it - in memory, and on disk so that
           closing the page does not lose it either. The disk write is not
           waited for: it protects against a reload, and must never delay an
           upload that is about to succeed anyway. */
        this.pending = {
            key: pendingKey(this.access.AttemptId, q.AttemptQuestionId),
            attemptId: this.access.AttemptId,
            attemptQuestionId: q.AttemptQuestionId,
            seconds: seconds,
            fileName: fileName,
            blob: blob,
            savedAt: Date.now(),
            uploadId: newUploadId()
        };
        /* After the last piece is written, because saving the whole answer
           also clears its pieces away. */
        var finished = this.pending;
        this.saving = this.chunkWrites.then(function () { return savePendingAnswer(finished); });
        this.chunkWrites = this.saving;

        this.state = 'uploading';
        this.sendPending();
    }

    /* Sends the pending answer. Called for a fresh answer, for each retry
       while offline, and for answers left over from an earlier page load. */
    private sendPending() {
        var p = this.pending;
        if (!p || this.uploadSub) { return; }

        if (!navigator.onLine) { this.goOffline(); return; }

        /* A retry from the offline screen stays on it, with its progress
           shown there, rather than flicking back to the question panel each
           time a connection is tried. */
        if (this.state !== 'offline') { this.state = 'uploading'; }
        this.lastProgressAt = Date.now();
        this.startWatchdog();

        if (this.wholeUploads) { this.sendWhole(p); } else { this.sendPiece(p); }
    }

    /* The next piece of the answer, or the finish once they are all there. */
    private sendPiece(p: PendingAnswer) {
        var total = p.blob.size;
        var from = p.sentBytes || 0;
        if (from >= total) { this.finishUpload(p); return; }

        var piece = p.blob.slice(from, Math.min(from + this.pieceBytes, total));
        this.uploadSub = this.api.uploadAnswerPart(this.token, p.attemptId, p.attemptQuestionId,
                                                   p.uploadId, from, piece).subscribe(
            (ev: any) => {
                if (ev.type === HttpEventType.UploadProgress) {
                    this.lastProgressAt = Date.now();
                    this.uploadPercent = Math.min(99, Math.round(
                        (from + Math.min(ev.loaded, piece.size)) / total * 100));
                } else if (ev.type === HttpEventType.Response) {
                    this.uploadSub = null;
                    this.lastProgressAt = Date.now();
                    this.onUploadState(p, from, ev.body);
                }
            },
            err => this.onSendFailed(err, p, piece.size));
    }

    private finishUpload(p: PendingAnswer) {
        this.uploadSub = this.api.finishAnswerUpload(this.token, p.attemptId, p.attemptQuestionId,
                                                     p.uploadId, p.blob.size, p.seconds, p.fileName).subscribe(
            (state: any) => {
                this.uploadSub = null;
                this.onUploadState(p, p.blob.size, state);
            },
            err => this.onSendFailed(err, p, 0));
    }

    /* The server's own count decides what is sent next. Usually that is the
       next piece; after a reload it is wherever the earlier page got to. */
    private onUploadState(p: PendingAnswer, sentFrom: number, state: any) {
        if (state && state.Stored) { this.stopWatchdog(); this.onPendingStored(p); return; }

        var received = state && state.Received >= 0 ? state.Received : sentFrom;
        /* No further on, or more than there is: not something another
           immediate request will fix. */
        if (received === sentFrom || received > p.blob.size) {
            if (received > p.blob.size) { p.uploadId = newUploadId(); received = 0; }
            p.sentBytes = received;
            this.stopWatchdog();
            this.goOffline(true);
            return;
        }
        p.sentBytes = received;
        this.sendPiece(p);
    }

    private sendWhole(p: PendingAnswer) {
        this.uploadPercent = 0;
        this.uploadSub = this.api.uploadAnswer(this.token, p.attemptId, p.attemptQuestionId,
                                               p.seconds, p.blob, p.fileName).subscribe(
            (ev: any) => {
                if (ev.type === HttpEventType.UploadProgress) {
                    this.lastProgressAt = Date.now();
                    if (ev.total) { this.uploadPercent = Math.round(ev.loaded / ev.total * 100); }
                } else if (ev.type === HttpEventType.Response) {
                    this.uploadSub = null;
                    this.stopWatchdog();
                    this.onPendingStored(p);
                }
            },
            err => this.onSendFailed(err, p, 0));
    }

    /* Nothing here gives the answer up. The candidate is never sent back to
       record it again: it was recorded, and it is still here. */
    private onSendFailed(err: any, p: PendingAnswer, pieceSize: number) {
        this.uploadSub = null;
        this.stopWatchdog();
        if (this.isSuperseded(err)) { this.supersede(); return; }

        /* The connection, not the answer: keep it and wait. */
        if (this.isNetworkError(err)) { this.goOffline(); return; }

        if (err.status === 401) { this.interviewClosed(); return; }

        if ((err.status === 404 || err.status === 405) && !this.wholeUploads) {
            this.wholeUploads = true;
            this.sendPending();
            return;
        }

        /* Too much for this server in one go: smaller pieces, at once. */
        if (err.status === 413 && pieceSize > this.minPieceBytes) {
            this.pieceBytes = Math.max(this.minPieceBytes, Math.floor(pieceSize / 2));
            this.sendPending();
            return;
        }

        this.goOffline(true);
    }

    /* The 60 minutes are over (or HR withdrew the invite): the server will
       not take anything more, however often it is sent. The answer is left on
       disk rather than deleted. */
    private interviewClosed() {
        this.fail('This interview has closed, so nothing more can be sent. '
            + 'The answers saved before it closed are with the recruitment team.');
    }

    /* The server has the answer. Only now is the next question shown. */
    private onPendingStored(p: PendingAnswer) {
        /* After the disk write, not alongside it: a quick upload can finish
           before the write does, and deleting first would leave the copy. */
        this.saving.then(function () { deletePendingAnswer(p.key); });
        this.pending = null;
        this.saveTrouble = false;
        this.uploadPercent = 0;
        this.errorMsg = '';
        if (this.answeredIds.indexOf(p.attemptQuestionId) < 0) {
            this.answeredIds.push(p.attemptQuestionId);
        }

        if (this.deliveringLeftovers) {
            this.leftoversDelivered++;
            this.deliverNextLeftover();
            return;
        }

        this.stopRetry();
        /* Only once the answer is safely stored. Metrics for a recording
           that never arrived would describe nothing. */
        this.sendMetrics(p.attemptQuestionId);
        this.advance();
    }

    /* ---- losing the connection --------------------------------------------- */

    /* Only failures that mean "could not get through": no response at all,
       a timeout, or a gateway in front of the API that could not reach it.
       A 500 is the API answering: that is retried as well, but the screen
       must not blame the candidate's connection for it. */
    private isNetworkError(err: any): boolean {
        if (!navigator.onLine) { return true; }
        var status = err ? err.status : 0;
        return status === 0 || status === 408 || status === 502 || status === 503 || status === 504;
    }

    /* Holds the interview where it is until the connection is back. Nothing
       moves on from here except a successful send. */
    private goOffline(saveTrouble?: boolean) {
        this.cancelLeadIn();
        this.errorMsg = '';
        if (this.state !== 'offline' || this.saveTrouble !== !!saveTrouble) {
            this.voice.say(saveTrouble
                ? 'Your answer is still being saved. You do not need to answer again. Please wait, and keep this page open.'
                : 'You are offline. Your answers are safe. Please reconnect to the internet, and we will carry on.');
        }
        this.saveTrouble = !!saveTrouble;
        this.state = 'offline';
        this.startRetry();
    }

    private startRetry() {
        if (this.retryHandle) { return; }
        var self = this;
        this.retryHandle = setInterval(function () {
            self.zone.run(function () { self.retryNow(); });
        }, this.retryMs);
    }

    private stopRetry() {
        if (this.retryHandle) { clearInterval(this.retryHandle); this.retryHandle = null; }
    }

    /* For the offline screen. */
    get isSending(): boolean { return !!this.uploadSub || !!this.finishSub; }
    get hasPendingAnswer(): boolean { return !!this.pending; }
    get isPendingFinish(): boolean { return this.pendingFinish && !this.pending; }
    get pendingQuestionNumber(): number {
        if (!this.pending) { return 0; }
        for (var i = 0; i < this.questions.length; i++) {
            if (this.questions[i].AttemptQuestionId === this.pending.attemptQuestionId) { return i + 1; }
        }
        return 0;
    }

    /* The offline screen's button: the same attempt the timer makes, now. */
    tryAgainNow() { this.retryNow(); }

    /* One attempt to get going again, if nothing is already in flight. */
    private retryNow() {
        if (this.state !== 'offline' || this.uploadSub || this.finishSub) { return; }
        if (!navigator.onLine) { return; }

        if (this.pending) { this.sendPending(); return; }
        if (this.pendingFinish) { this.finish(); return; }

        /* Nothing was owed - the connection dropped between questions.
           Carry on from where the interview was. */
        this.stopRetry();
        if (this.deliveringLeftovers) { this.deliverNextLeftover(); return; }
        this.goReadyOrDevice(true);
    }

    /* Watches the browser's own view of the connection while the interview
       runs, and warns before the page is closed or reloaded. */
    private startConnectionWatch() {
        this.stopConnectionWatch();
        var self = this;
        this.networkDown = !navigator.onLine;

        this.offlineHandler = function () { self.zone.run(function () { self.onBrowserOffline(); }); };
        this.onlineHandler = function () { self.zone.run(function () { self.onBrowserOnline(); }); };
        window.addEventListener('offline', this.offlineHandler);
        window.addEventListener('online', this.onlineHandler);

        /* The browser shows its own generic wording; ours is on the screen.
           Only while something would actually be lost. */
        this.beforeUnloadHandler = function (e: any) {
            if (!self.interviewRunning && !self.pending && !self.pendingFinish) { return undefined; }
            var msg = 'Your interview is still in progress. If you leave now, it may not be saved.';
            e.preventDefault();
            e.returnValue = msg;
            return msg;
        };
        window.addEventListener('beforeunload', this.beforeUnloadHandler);

        /* If they reload anyway, the reloaded page continues as this tab
           rather than arriving as a second one (see roomSessionId). */
        /* And whether it is a reload or a close, the server is told this page
           is gone, so the next page to open the interview resumes it rather
           than being counted as a second copy. */
        this.pageHideHandler = function () {
            if (!self.holdsSession) { return; }
            self.api.handOffRoomSession();
            self.api.leaveRoomSession(self.token, self.access.AttemptId);
        };
        window.addEventListener('pagehide', this.pageHideHandler);

        this.startDeviceWatch();
    }

    private stopConnectionWatch() {
        if (this.offlineHandler) { window.removeEventListener('offline', this.offlineHandler); this.offlineHandler = null; }
        if (this.onlineHandler) { window.removeEventListener('online', this.onlineHandler); this.onlineHandler = null; }
        if (this.beforeUnloadHandler) {
            window.removeEventListener('beforeunload', this.beforeUnloadHandler);
            this.beforeUnloadHandler = null;
        }
        if (this.pageHideHandler) { window.removeEventListener('pagehide', this.pageHideHandler); this.pageHideHandler = null; }
        this.stopDeviceWatch();
        this.abortTransfers();
        this.stopRetry();
        this.networkDown = false;
    }

    private onBrowserOffline() {
        this.networkDown = true;
        this.timeline.on('offline');

        /* A send in flight will not finish now. Stopping it here moves to the
           offline screen at once, rather than after a long network timeout. */
        if (this.uploadSub || this.finishSub) {
            this.abortTransfers();
            this.goOffline();
            return;
        }

        /* Between questions: hold here rather than open the next one. While
           recording nothing changes - the answer records locally and the
           banner says so; it is sent once they finish. */
        if (this.state === 'ready' || this.state === 'uploading' || this.state === 'offline') { this.goOffline(); return; }
    }

    private onBrowserOnline() {
        this.networkDown = false;
        this.timeline.off('offline');
        this.retryNow();
    }

    /* A connection that drops without the browser noticing - wifi still up,
       no route out - leaves an upload hanging with no error for minutes.
       No progress for stallMs and it is treated as lost. Retrying after a
       false alarm only uploads the answer twice; the newest copy counts. */
    private startWatchdog() {
        this.stopWatchdog();
        var self = this;
        this.watchdogHandle = setInterval(function () {
            if (!self.uploadSub || Date.now() - self.lastProgressAt < self.stallMs) { return; }
            self.zone.run(function () {
                self.abortTransfers();
                self.goOffline();
            });
        }, 5000);
    }

    private stopWatchdog() {
        if (this.watchdogHandle) { clearInterval(this.watchdogHandle); this.watchdogHandle = null; }
    }

    private abortTransfers() {
        this.stopWatchdog();
        if (this.uploadSub) { try { this.uploadSub.unsubscribe(); } catch (e) { /* done */ } this.uploadSub = null; }
        if (this.finishSub) { try { this.finishSub.unsubscribe(); } catch (e) { /* done */ } this.finishSub = null; }
    }

    /* ---- answers left from an earlier page load ---------------------------- */

    /* The candidate closed or reloaded the page while an answer was waiting
       for the connection. It is still on disk: deliver it before showing the
       next question, exactly as if the page had never closed. */
    private enterRoom() {
        var self = this;
        loadPendingAnswers(this.access.AttemptId).then(function (list) {
            self.zone.run(function () {
                var known: { [id: number]: boolean } = {};
                for (var i = 0; i < self.questions.length; i++) { known[self.questions[i].AttemptQuestionId] = true; }

                self.leftovers = [];
                for (var j = 0; j < list.length; j++) {
                    var a = list[j];
                    /* Already on the server - its reply was lost, or a later
                       take replaced it - or no longer a question here. */
                    if (!known[a.attemptQuestionId] || self.answeredIds.indexOf(a.attemptQuestionId) >= 0) {
                        deletePendingAnswer(a.key);
                    } else {
                        self.leftovers.push(a);
                    }
                }

                self.deliveringLeftovers = self.leftovers.length > 0;
                self.leftoversDelivered = 0;
                self.leftoversInterrupted = 0;
                self.deliverNextLeftover();
            });
        });
    }

    private deliverNextLeftover() {
        var next = this.leftovers.shift();
        if (next) {
            this.pending = next;
            if (!next.uploadId) {
                /* Remembered, so that another reload carries on with it. */
                next.uploadId = newUploadId();
                this.saving = savePendingAnswer(next);
            }
            if (next.interrupted) { this.leftoversInterrupted++; }
            this.notice = next.interrupted
                ? 'Saving the answer you were recording when the page was reloaded…'
                : 'Saving an answer you recorded before the page was closed…';
            if (this.state !== 'offline') { this.state = 'uploading'; }
            this.sendPending();
            return;
        }

        this.deliveringLeftovers = false;
        this.stopRetry();
        /* A reload mid-answer counts as finishing that answer: what was
           recorded up to then is submitted and the interview moves on to the
           next question, as the room's resume path always does. */
        this.notice = this.leftoversInterrupted > 0
            ? 'The page was reloaded while you were answering. What you had recorded has been saved as your answer, and you can carry on with the next question.'
            : this.leftoversDelivered > 0
                ? 'Your earlier answer has been saved. You can carry on.'
                : '';

        this.currentIndex = this.firstUnansweredIndex();
        /* Every question already answered: the only thing left is to submit,
           which they would otherwise have to find a link for. */
        if (this.currentIndex < 0) { this.currentIndex = this.questions.length - 1; this.finish(); return; }
        this.goReadyOrDevice(false);
        if (this.state !== 'ready') { return; }
        this.announce(this.notice || this.answeredCount > 0
            ? this.notice + ' Press ' + this.startLabel + ' when you are ready.'
            : 'Let\'s begin. ' + (this.voice.on ? 'Recording starts as each question appears. Your microphone is off while I read it, and your time starts when I finish. ' : '')
                + 'Press ' + this.startLabel + ' when you are ready.');
    }

    private advance() {
        var next = this.firstUnansweredIndex();
        if (next < 0) { this.finish(); return; }
        this.currentIndex = next;
        this.notice = '';
        this.goReadyOrDevice(true);
    }

    /* Every way back to a question comes through here, so a camera or
       microphone that was lost while an answer was uploading - or while the
       room waited for the connection - holds the interview on the device
       screen instead of opening a question nobody can be seen answering. */
    private goReadyOrDevice(leadIn: boolean) {
        if (this.deviceLost) { this.enterDevicePause(); return; }
        var wasOffline = this.state === 'offline';
        this.state = 'ready';
        /* The first question keeps its button: nothing should record before
           the applicant has deliberately begun. */
        if (!leadIn || this.answeredIds.length === 0) { return; }
        /* Never into a recording behind the candidate's back: away from the
           tab or out of full screen, the question waits behind its button,
           which also puts full screen back. */
        if (document.hidden || !this.layoutOk) { return; }
        this.startRecording(wasOffline ? 'You are back online.' : 'Thank you.');
    }

    /* After the first answer, the interview carries itself: the next
       question starts recording on its own (see beginReading) and the
       applicant's only decision is when to move on.

       ONLY WITHIN A SITTING
       That happens from advance(), which means it follows an answer the
       applicant just gave. Someone who reconnects mid-interview lands on
       'ready' through the loading path instead and still gets a button -
       being dropped straight into a recording you did not ask for, moments
       after your connection came back, would be alarming. */

    private cancelLeadIn() {
        if (this.leadInHandle) { clearInterval(this.leadInHandle); this.leadInHandle = null; }
        this.autoStartIn = 0;
    }

    /* Whether moving on from here ends the interview rather than opening
       another question. The button says what it will actually do. */
    /* True in the one moment before the sitting begins: the applicant is
       looking at the room with START ANSWERING in front of them and has not
       pressed it yet. It is also true for someone who reconnects between
       questions, which is the same situation - nothing is recording and
       nothing should be read yet.

       Used to keep the question hidden until then. Showing it earlier let an
       applicant read and rehearse the first question for as long as they
       liked, which the timed ones are meant to prevent and which made the
       first answer not comparable with the rest. */
    get isAwaitingStart(): boolean {
        return this.state === 'ready' && !this.autoStartIn;
    }

    readonly startLabel = 'Start Answering';

    get isLastQuestion(): boolean {
        var remaining = 0;
        for (var i = 0; i < this.questions.length; i++) {
            if (this.answeredIds.indexOf(this.questions[i].AttemptQuestionId) < 0) { remaining++; }
        }
        return remaining <= 1;
    }

    private firstUnansweredIndex(): number {
        for (var i = 0; i < this.questions.length; i++) {
            if (this.answeredIds.indexOf(this.questions[i].AttemptQuestionId) < 0) { return i; }
        }
        return -1;
    }

    /* ---- finishing -------------------------------------------------------- */

    /* Submitting early is allowed. A partial sitting is kept and shown to HR as
       partial rather than discarded, and it still counts as Conducted - the
       applicant reached the end of their session. */
    /* Submitting waits for the connection like an answer does. The server
       treats a repeated submit as success, so a submit whose reply was lost
       mid-drop can simply be sent again. */
    finish() {
        if (this.finishSub || this.pending) { return; }
        this.cancelLeadIn();
        this.pendingFinish = true;

        if (!navigator.onLine) { this.goOffline(); return; }
        if (this.state !== 'offline') { this.state = 'loading'; }

        this.finishSub = this.api.completeInterview(this.token, this.access.AttemptId).subscribe(
            () => {
                this.finishSub = null;
                this.pendingFinish = false;
                this.saveTrouble = false;
                this.stopGuards();
                this.releaseCamera();
                this.notice = '';
                this.state = 'done';
                var name = firstName(this.access.CandidateName);
                this.voice.say('Thank you' + (name ? ', ' + name : '') + '. Your interview is submitted, '
                    + 'and the recruitment team will be in touch. You can close this page now.');
            },
            err => {
                this.finishSub = null;
                if (this.isSuperseded(err)) { this.supersede(); return; }
                if (this.isNetworkError(err)) { this.goOffline(); return; }
                if (err.status === 401) { this.interviewClosed(); return; }
                /* Every answer is stored; only the submit is owed. Back to
                   'ready' here would offer to record a question again. */
                this.goOffline(true);
            });
    }

    get answeredCount(): number { return this.answeredIds.length; }
    get totalCount(): number { return this.questions.length; }

    /* ---- helpers ----------------------------------------------------------- */

    private fail(message: string) {
        this.abortTransfers();
        this.deviceLost = '';
        this.stopGuards();
        this.clearReading();
        this.stopTicking();
        this.cancelLeadIn();
        this.stopObservers();
        this.releaseCamera();
        this.state = 'error';
        this.errorMsg = message;
        this.hush();
        if (this.access) { this.voice.say('Something went wrong. ' + message); }
    }

    private messageFrom(err: any, fallback: string): string {
        if (err && err.error && err.error.message) { return err.error.message; }
        if (err && err.status === 0) {
            return 'We could not reach the server. Please check your connection and try again.';
        }
        return fallback;
    }
}
