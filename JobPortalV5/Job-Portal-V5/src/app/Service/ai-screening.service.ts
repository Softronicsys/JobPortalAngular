import { Injectable } from '@angular/core';
import { HttpClient, HttpHeaders, HttpRequest, HttpEvent } from '@angular/common/http';
import { Observable } from 'rxjs';
import { AppConfigService } from './app-config.service';

/*
 * AI screening - the applicant's side.
 *
 * TWO LINKS, TWO TOKENS, NO SESSION
 * The applicant reaches these pages from an email, possibly days after it was
 * sent, when any portal session has long expired. So the token in the link IS
 * the credential and every endpoint here is anonymous: no Authorization header,
 * no "login" header, nothing read from storage.
 *
 *   inviteToken -> the scheduling page (openInvite / submitSlot)
 *   roomToken   -> the interview room  (openInterview, then the room calls)
 *
 * The room calls replay the room token in X-Room-Token on every request, which
 * is what the API's AIScreeningRoomController expects.
 *
 * The applicant never requests an interview - HR invites them - so there is
 * deliberately no "request" call here.
 */

/* ---- response shapes, mirroring the API DTOs ------------------------------ */

export interface ScreeningQuestion {
    AttemptQuestionId: number;
    Priority: number;
    QuestionText: string;
    TimeLimitSeconds: number;
}

/* What the room observed while one answer was being recorded.

   Every field is optional on purpose. The two measurements are independent:
   speech comes from the microphone meter and always works, head pose needs a
   model that may not load on an older phone. One failing must not take the
   other's numbers with it, so each is sent if and only if it was measured. */
export interface ScreeningQuestionMetrics {
    Source: string;
    SampleCount?: number;

    /* head pose */
    FaceVisiblePercent?: number;
    StabilityScore?: number;
    LookAwayCount?: number;
    LookAwaySeconds?: number;
    MeanAbsYawDegrees?: number;
    MeanAbsPitchDegrees?: number;
    MaxAbsYawDegrees?: number;
    MaxAbsPitchDegrees?: number;

    /* speech */
    SpeakingPercent?: number;
    LongestSilenceSeconds?: number;
    SilenceAlertCount?: number;

    /* camera covered or too dark, share of the answer */
    CameraBlockedPercent?: number;
    /* when each thing happened in this recording, as JSON text */
    MetricsJson?: string;
}

/* The company's portal colours, served with both landing payloads.

   These pages open from an emailed link with no portal session, so the usual
   route - app.component calling GetJobPortalConfiguration with
   GetCompanyParameter.CompanyId - cannot work here: that service is filled in
   during the normal landing flow and is empty on a token-only page. The API
   knows the company from the attempt the token resolved to, so it sends the
   theme rather than the browser asking about a company it does not know. */
/* What the signed-in applicant is told about their AI screening.

   Stage is decided on the server, so the rules about what counts as expired
   live in one place rather than being reimplemented here:

     None | Schedule | Interview | Completed | Expired

   Token is populated only for Schedule and Interview, and is the same token
   the matching email carries. */
export interface ScreeningMyStatus {
    Stage: string;
    Message: string;
    AttemptId: number;
    Token: string;
    RoleName: string;
    InviteStatus: string;
    InterviewStatus: string;
    ScheduledStartAt: string;
    ScheduledEndAt: string;

    /* The vacancy this screening belongs to, so My Jobs can put the button on
       the right row rather than assuming one application. */
    JobCode: string;

    /* True once the room will actually admit them. Decided on the server, not
       from the browser clock. */
    IsRoomOpen: boolean;
}

export interface ScreeningTheme {
    ThemeColor: string;
    HeaderColor: string;
    FontColor: string;
}

/* What the scheduling page shows. EarliestStartAt/LatestStartAt bound the
   picker; InviteExpiresAt is when the chance to answer runs out, which is a
   different thing and is shown separately. */
export interface ScreeningInviteLanding {
    AttemptId: number;
    CandidateName: string;
    RoleName: string;
    JobTitle: string;
    JobCode: string;
    DurationMinutes: number;
    QuestionCount: number;
    EarliestStartAt: string;
    LatestStartAt: string;
    InviteExpiresAt: string;
    IsScheduled: boolean;
    ScheduledStartAt: string;
    ScheduledEndAt: string;

    /* The reschedule allowance. Limit 0 means the first slot is final.
       Remaining is already clamped at 0 by the API. */
    RescheduleLimit: number;
    ReschedulesUsed: number;
    ReschedulesRemaining: number;

    /* When the room link starts and stops working, either side of the
       booked slot, in minutes. */
    LinkAccessBeforeMinutes: number;
    LinkAccessAfterMinutes: number;

    SupportContactName: string;
    SupportContactChannel: string;
    Theme: ScreeningTheme;
}

export interface ScreeningSlotResult {
    Message: string;
    AttemptId: number;
    ScheduledStartAt: string;
    ScheduledEndAt: string;
    InviteStatus: string;
    InterviewStatus: string;
    /* TEMPORARY - the room link, which the second email will carry. Shown on
       the confirmation screen only while email is not wired. */
    InterviewUrl: string;
    InterviewLinkExpiresAt: string;
}

export interface ScreeningRoomAccess {
    AttemptId: number;
    AppId: number;
    CandidateName: string;
    RoleName: string;
    ScheduledStartAt: string;
    ScheduledEndAt: string;
    ExpiresAt: string;
    SupportContactName: string;
    SupportContactChannel: string;
    Questions: ScreeningQuestion[];
    /* True only once START AI INTERVIEW has been pressed - on this visit or
       an earlier one. False means the link was opened and nothing more, so
       there is no progress to resume and the room's other endpoints will
       refuse the call until startInterview runs. */
    HasStarted?: boolean;
    Theme: ScreeningTheme;
}

export interface ScreeningConsentState {
    AttemptId: number;
    MayRecord: boolean;
    MissingConsents: string[];
    Consents: any[];
}

export interface ScreeningProgress {
    AttemptId: number;
    InterviewStatus: string;
    QuestionCount: number;
    AnsweredCount: number;
    IsComplete: boolean;
    NextAttemptQuestionId: number;
    Answers: any[];
}

@Injectable()
export class AiScreeningService {

    constructor(private http: HttpClient, private config: AppConfigService) { }

    /* baseUrl comes from assets/app-config.json, the same source every other
       service uses. The AI screening controllers are attribute-routed under
       api/<controller>, unlike the older endpoints that sit at the root. */
    private url(path: string): string {
        var base = (this.config.environment && this.config.environment.baseUrl) || '';
        if (base.length > 0 && base.charAt(base.length - 1) !== '/') {
            base = base + '/';
        }
        return base + path;
    }

    /* ---- the signed-in route ---------------------------------------------

       The emailed links stay the primary way in. This is for an applicant who
       has signed into the portal and no longer has the email: the server says
       which stage they are at and hands back the same token the matching email
       carries, so both doors lead to the same two pages.

       No header is set here - jobportal-auth.interceptor attaches the Bearer
       token to every HttpClient request, and the session IS the credential for
       this one call. */
    /* One status per vacancy the applicant has applied for.

       "Vacancies I have applied for" is a list, so the status beside each
       row has to be one too. MyScreening (singular) still answers with the
       most actionable one, for the page that shows a single status. */
    getMyScreenings(): Observable<ScreeningMyStatus[]> {
        return this.http.get<ScreeningMyStatus[]>(this.url('api/AIScreeningAttempt/MyScreenings'));
    }

    getMyScreening(): Observable<ScreeningMyStatus> {
        return this.http.get<ScreeningMyStatus>(this.url('api/AIScreeningAttempt/MyScreening'));
    }

    /* Which open copy of the room this page is. One per page load, so two
       tabs on the same link are two sessions and the API can tell them apart:
       the newest one to claim the interview is the one allowed to record. */
    readonly roomSessionId: string = AiScreeningService.inheritOrNewSessionId();

    /* A REFRESH IS THE SAME TAB, NOT A NEW ONE.
       Without this a reloaded page arrives as a new session while the old
       page's heartbeat is still fresh on the server, and is told the
       interview is "open somewhere else". So the room hands its session id
       over as the page unloads (handOffRoomSession), and the next load of
       the same tab takes it back.

       sessionStorage, because it belongs to the tab: a new tab never sees
       it. The hand-over is taken (and removed) on load and only honoured if
       it is seconds old, so a tab duplicated later - which copies
       sessionStorage - does not inherit a session that is still in use. */
    private static readonly handOffKey = 'ai-screening-room-session';
    private static readonly handOffMaxAgeMs = 30000;

    private static inheritOrNewSessionId(): string {
        try {
            var raw = window.sessionStorage.getItem(AiScreeningService.handOffKey);
            window.sessionStorage.removeItem(AiScreeningService.handOffKey);
            if (raw) {
                var saved = JSON.parse(raw);
                if (saved && saved.id && Date.now() - saved.at < AiScreeningService.handOffMaxAgeMs) {
                    return saved.id;
                }
            }
        } catch (e) { /* storage unavailable - a fresh session is fine */ }
        return AiScreeningService.newSessionId();
    }

    /* Tells the server this page is closing, so the interview stops counting
       as open here. A beacon, because it is the one request a closing page
       can rely on; text/plain, because a beacon may not send custom headers
       and anything else would need a CORS preflight it never gets to make.
       Best-effort: if it is lost, the claim simply goes stale on its own. */
    leaveRoomSession(roomToken: string, attemptId: number) {
        try {
            var nav: any = navigator;
            if (!nav.sendBeacon) { return; }
            var body = JSON.stringify({ AttemptId: attemptId, Token: roomToken, Session: this.roomSessionId });
            nav.sendBeacon(this.url('api/AIScreeningRoom/LeaveSession'),
                           new Blob([body], { type: 'text/plain' }));
        } catch (e) { /* the page is closing anyway */ }
    }

    /* Called by the room as the page unloads, while it holds the interview. */
    handOffRoomSession() {
        try {
            window.sessionStorage.setItem(AiScreeningService.handOffKey,
                JSON.stringify({ id: this.roomSessionId, at: Date.now() }));
        } catch (e) { /* storage unavailable */ }
    }

    private static newSessionId(): string {
        var c: any = (window as any).crypto;
        var bytes = new Array(16);
        if (c && c.getRandomValues) {
            var buf = new Uint8Array(16);
            c.getRandomValues(buf);
            for (var i = 0; i < 16; i++) { bytes[i] = buf[i]; }
        } else {
            for (var j = 0; j < 16; j++) { bytes[j] = Math.floor(Math.random() * 256); }
        }
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        var hex = bytes.map(function (b: number) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
        return hex.substr(0, 8) + '-' + hex.substr(8, 4) + '-' + hex.substr(12, 4) + '-' +
               hex.substr(16, 4) + '-' + hex.substr(20, 12);
    }

    private roomHeaders(roomToken: string): HttpHeaders {
        return new HttpHeaders({ 'X-Room-Token': roomToken, 'X-Room-Session': this.roomSessionId });
    }

    /* Makes this tab the one in use. The newest claim wins, so reopening the
       link in a new tab or on another device takes over from the old one. */
    claimRoomSession(roomToken: string, attemptId: number, closedSession: string | null): Observable<{ Active: boolean }> {
        return this.http.post<{ Active: boolean }>(
            this.url('api/AIScreeningRoom/ClaimSession'),
            { AttemptId: attemptId, ClosedSessionId: closedSession },
            { headers: this.roomHeaders(roomToken) });
    }

    /* Asked on opening a started interview: is another tab or device in it
       right now? Read-only - asking does not take anything over. */
    getRoomSessionState(roomToken: string, attemptId: number): Observable<{ HeldElsewhere: boolean }> {
        return this.http.get<{ HeldElsewhere: boolean }>(
            this.url('api/AIScreeningRoom/GetSessionState'),
            { headers: this.roomHeaders(roomToken), params: { AttemptId: String(attemptId) } });
    }

    /* Whether this tab is still the one in use. */
    roomHeartbeat(roomToken: string, attemptId: number): Observable<{ Active: boolean }> {
        return this.http.post<{ Active: boolean }>(
            this.url('api/AIScreeningRoom/Heartbeat'),
            { AttemptId: attemptId },
            { headers: this.roomHeaders(roomToken) });
    }

    /* The candidate left the interview tab and came back. */
    reportTabSwitch(roomToken: string, attemptId: number, attemptQuestionId: number,
                    awaySeconds: number, whileRecording: boolean): Observable<any> {
        return this.http.post<any>(
            this.url('api/AIScreeningRoom/ReportTabSwitch'),
            {
                AttemptId: attemptId,
                AttemptQuestionId: attemptQuestionId || null,
                AwaySeconds: awaySeconds,
                WhileRecording: whileRecording
            },
            { headers: this.roomHeaders(roomToken) });
    }

    /* The camera or microphone stopped working (restored false), or works
       again after the pause (restored true). Kind: camera | microphone |
       permission. For HR's integrity panel. */
    /* How the interview window was used, beyond the tab itself:
         focus      - the candidate worked in another window
         fullscreen - the interview left full screen
         window     - the window was made smaller than the screen (where
                      full screen is not available)
         display    - a second screen is connected (once per sitting) */
    reportWindowEvent(roomToken: string, attemptId: number, report: {
        kind: string, attemptQuestionId: number, awaySeconds: number,
        whileRecording: boolean, windowPercent?: number
    }): Observable<any> {
        return this.http.post<any>(
            this.url('api/AIScreeningRoom/ReportWindowEvent'),
            {
                AttemptId: attemptId,
                AttemptQuestionId: report.attemptQuestionId || null,
                Kind: report.kind,
                AwaySeconds: report.awaySeconds,
                WhileRecording: report.whileRecording,
                WindowPercent: report.windowPercent == null ? null : report.windowPercent
            },
            { headers: this.roomHeaders(roomToken) });
    }

    reportDeviceIssue(roomToken: string, attemptId: number, report: {
        attemptQuestionId: number, kind: string, restored: boolean,
        whileRecording: boolean, secondsIntoAnswer: number, pausedSeconds: number
    }): Observable<any> {
        return this.http.post<any>(
            this.url('api/AIScreeningRoom/ReportDeviceIssue'),
            {
                AttemptId: attemptId,
                AttemptQuestionId: report.attemptQuestionId || null,
                Kind: report.kind,
                Restored: report.restored,
                WhileRecording: report.whileRecording,
                SecondsIntoAnswer: report.secondsIntoAnswer,
                PausedSeconds: report.pausedSeconds
            },
            { headers: this.roomHeaders(roomToken) });
    }

    /* ---- the scheduling page --------------------------------------------- */

    /* Opens the invite. Reads only - it does not consume the token or start
       any clock, so an applicant may look at the page and come back. */
    openInvite(inviteToken: string): Observable<ScreeningInviteLanding> {
        return this.http.get<ScreeningInviteLanding>(
            this.url('api/AIScreeningAttempt/OpenInvite'),
            { params: { token: inviteToken } });
    }

    /* The whole of the applicant's interaction. Calling it again reschedules,
       which issues a new room token and kills the previously emailed link. */
    submitSlot(inviteToken: string, scheduledStartAt: string): Observable<ScreeningSlotResult> {
        return this.http.post<ScreeningSlotResult>(
            this.url('api/AIScreeningAttempt/SubmitSlot'),
            { Token: inviteToken, ScheduledStartAt: scheduledStartAt });
    }

    /* ---- the interview room ----------------------------------------------- */

    /* Entering the room. A DIFFERENT token from the one above. Refused before
       the scheduled start, and refused without starting the expiry clock, so
       opening the email early is harmless. */
    openInterview(roomToken: string): Observable<ScreeningRoomAccess> {
        return this.http.get<ScreeningRoomAccess>(
            this.url('api/AIScreeningAttempt/OpenInterview'),
            { params: { token: roomToken } });
    }

    /* START AI INTERVIEW. Separate from openInterview because opening the
       link is not starting the interview: until this call the attempt stays
       Waiting, so HR's screen does not claim an interview is under way on
       the strength of a clicked link. It is also what unlocks the room's
       other calls, which all require the attempt to be InProgress. */
    startInterview(roomToken: string, attemptId: number): Observable<any> {
        return this.http.post<any>(
            this.url('api/AIScreeningAttempt/StartInterview'),
            null,
            { params: { token: roomToken, attemptId: String(attemptId) } });
    }

    getConsentState(roomToken: string, attemptId: number): Observable<ScreeningConsentState> {
        return this.http.get<ScreeningConsentState>(
            this.url('api/AIScreeningRoom/GetConsentState'),
            { headers: this.roomHeaders(roomToken), params: { AttemptId: String(attemptId) } });
    }

    recordConsent(roomToken: string, attemptId: number, consentType: string,
                  granted: boolean, policyVersion: string): Observable<ScreeningConsentState> {
        return this.http.post<ScreeningConsentState>(
            this.url('api/AIScreeningRoom/RecordConsent'),
            {
                AttemptId: attemptId,
                ConsentType: consentType,
                Granted: granted,
                PolicyVersion: policyVersion
            },
            { headers: this.roomHeaders(roomToken) });
    }

    /* One piece of an answer. Recordings are sent in pieces because a whole one
       can be larger than the web server accepts in a single request, and the
       server refuses it before the API is ever reached. The reply says how much
       of the recording the server now holds, which is where the next piece
       starts - so an interrupted upload carries on rather than starting over. */
    uploadAnswerPart(roomToken: string, attemptId: number, attemptQuestionId: number,
                     uploadId: string, offset: number, piece: Blob): Observable<HttpEvent<any>> {
        var form = new FormData();
        form.append('AttemptId', String(attemptId));
        form.append('AttemptQuestionId', String(attemptQuestionId));
        form.append('UploadId', uploadId);
        form.append('Offset', String(offset));
        form.append('file', piece, 'piece');

        return this.http.request<any>(new HttpRequest('POST',
            this.url('api/AIScreeningRoom/UploadAnswerPart'),
            form,
            { headers: this.roomHeaders(roomToken), reportProgress: true }));
    }

    /* Every piece is there: store it as the answer. Safe to repeat. */
    finishAnswerUpload(roomToken: string, attemptId: number, attemptQuestionId: number, uploadId: string,
                       totalBytes: number, durationSeconds: number, fileName: string): Observable<any> {
        return this.http.post<any>(
            this.url('api/AIScreeningRoom/FinishAnswerUpload'),
            {
                AttemptId: attemptId,
                AttemptQuestionId: attemptQuestionId,
                UploadId: uploadId,
                TotalBytes: totalBytes,
                DurationSeconds: durationSeconds,
                FileName: fileName
            },
            { headers: this.roomHeaders(roomToken) });
    }

    /* The whole answer in one request. Only used against an API from before
       the two calls above.

       One answer per question, uploaded as each finishes rather than all at the
       end - so a dropped connection costs one answer, not the whole interview.
       multipart/form-data: Content-Type is deliberately NOT set, so the browser
       adds the multipart boundary itself. */
    uploadAnswer(roomToken: string, attemptId: number, attemptQuestionId: number,
                 durationSeconds: number, file: Blob, fileName: string): Observable<HttpEvent<any>> {
        var form = new FormData();
        form.append('AttemptId', String(attemptId));
        form.append('AttemptQuestionId', String(attemptQuestionId));
        form.append('DurationSeconds', String(durationSeconds));
        form.append('file', file, fileName);

        /* As events, with upload progress, rather than a single reply. The
           room watches the progress to tell a slow upload from a dead one:
           a connection that drops mid-upload often raises no error at all
           for minutes, and the room would otherwise sit there waiting. */
        return this.http.request<any>(new HttpRequest('POST',
            this.url('api/AIScreeningRoom/UploadAnswer'),
            form,
            { headers: this.roomHeaders(roomToken), reportProgress: true }));
    }

    /* What the room observed while one answer was recorded.

       Fired after the answer itself is safely uploaded, and deliberately not
       waited on: a stability score is a side-observation of the interview,
       and nobody's interview should stall - let alone fail - because a
       metrics row did not save. The caller subscribes and ignores the result
       either way. */
    saveQuestionMetrics(roomToken: string, attemptId: number,
                        attemptQuestionId: number, metrics: ScreeningQuestionMetrics): Observable<any> {
        var body: any = {
            AttemptId: attemptId,
            AttemptQuestionId: attemptQuestionId,
            Source: metrics.Source
        };

        /* Only send what was actually measured. A browser with no pose model
           sends its speech numbers alone, and the absent fields stay null in
           the database rather than arriving as a confident zero. */
        var keys = ['SampleCount', 'FaceVisiblePercent', 'StabilityScore',
                    'LookAwayCount', 'LookAwaySeconds',
                    'MeanAbsYawDegrees', 'MeanAbsPitchDegrees',
                    'MaxAbsYawDegrees', 'MaxAbsPitchDegrees',
                    'SpeakingPercent', 'LongestSilenceSeconds', 'SilenceAlertCount',
                    'CameraBlockedPercent'];
        for (var i = 0; i < keys.length; i++) {
            var v = (metrics as any)[keys[i]];
            if (v !== null && v !== undefined && !isNaN(v)) { body[keys[i]] = v; }
        }
        /* Text, so it cannot go through the number check above. */
        if (metrics.MetricsJson) { body.MetricsJson = metrics.MetricsJson; }

        return this.http.post<any>(
            this.url('api/AIScreeningRoom/SaveQuestionMetrics'),
            body,
            { headers: this.roomHeaders(roomToken) });
    }

    getProgress(roomToken: string, attemptId: number): Observable<ScreeningProgress> {
        return this.http.get<ScreeningProgress>(
            this.url('api/AIScreeningRoom/GetProgress'),
            { headers: this.roomHeaders(roomToken), params: { AttemptId: String(attemptId) } });
    }

    /* Finishing. Unanswered questions are allowed - a partial sitting is kept
       and shown to HR as partial rather than discarded - and it still counts as
       Conducted, because submitting IS reaching the end. */
    completeInterview(roomToken: string, attemptId: number): Observable<any> {
        return this.http.post<any>(
            this.url('api/AIScreeningRoom/CompleteInterview'),
            { AttemptId: attemptId },
            { headers: this.roomHeaders(roomToken) });
    }
}
