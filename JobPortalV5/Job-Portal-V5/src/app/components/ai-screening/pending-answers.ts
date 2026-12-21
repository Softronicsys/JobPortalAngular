/*
 * Answers that have been recorded but not yet stored on the server.
 *
 * WHY THIS EXISTS
 * An answer is uploaded once its recording stops. If the connection is down
 * then, the room holds the recording and waits - but holding it in memory
 * alone means closing or refreshing the page throws it away. So every answer
 * is written here the moment its recording stops, and removed only once the
 * server has confirmed it. Reopening the interview link uploads whatever is
 * still here before the next question is shown.
 *
 * AND WHILE IT IS STILL RECORDING
 * The recorder hands over a piece of video about every second, and each piece
 * is written here as it arrives (recordingChunks). A refresh or a closed tab
 * mid-answer therefore leaves everything up to the last second on disk; the
 * next page load joins the pieces back into one recording and submits it as
 * that question's answer. Pieces are joined in order and the first carries the
 * container header, so the result plays like any other recording.
 *
 * IndexedDB rather than localStorage because a video answer is a Blob of
 * several megabytes; localStorage holds strings, and only a few MB of them.
 *
 * EVERYTHING HERE IS BEST-EFFORT
 * A browser in private mode, or one out of quota, may refuse to store. The
 * interview must still work there - it just loses the reload protection - so
 * every function resolves rather than rejects on failure.
 */

export interface PendingAnswer {
    /* attemptId + ':' + attemptQuestionId - one pending answer per question,
       so a re-recorded answer replaces the earlier take, as on the server. */
    key: string;
    attemptId: number;
    attemptQuestionId: number;
    seconds: number;
    fileName: string;
    blob: Blob;
    savedAt: number;
    /* Names this upload on the server, so a page opened later carries on
       with it instead of sending the recording twice. */
    uploadId?: string;
    /* How much of it the server has said it holds. */
    sentBytes?: number;
    /* True when rebuilt from an answer cut short by a reload or a closed
       tab, rather than one the candidate finished. */
    interrupted?: boolean;
}

/* One piece of an answer that is still being recorded. */
export interface RecordingChunk {
    key: string;
    seq: number;
    attemptId: number;
    attemptQuestionId: number;
    startedAt: number;
    fileName: string;
    mime: string;
    data: Blob;
    at: number;
    /* false while the question was still being read, true once the answer
       had begun. Absent on pieces saved before the room recorded the
       question too, which are treated as answers, as they always were. */
    answering?: boolean;
}

var DB_NAME = 'hcms-ai-screening';
var ANSWERS = 'pendingAnswers';
var CHUNKS = 'recordingChunks';

/* One connection for the page, opened on first use. Writing a piece every
   second is too often to open and close the database each time. */
var dbPromise: Promise<any> = null;

function openDb(): Promise<any> {
    if (dbPromise) { return dbPromise; }

    dbPromise = new Promise(function (resolve) {
        var idb: any = (window as any).indexedDB;
        if (!idb) { resolve(null); return; }

        try {
            var req = idb.open(DB_NAME, 2);
            req.onupgradeneeded = function () {
                var db = req.result;
                if (!db.objectStoreNames.contains(ANSWERS)) {
                    db.createObjectStore(ANSWERS, { keyPath: 'key' });
                }
                if (!db.objectStoreNames.contains(CHUNKS)) {
                    var chunks = db.createObjectStore(CHUNKS, { keyPath: 'id', autoIncrement: true });
                    chunks.createIndex('byKey', 'key', { unique: false });
                }
            };
            req.onsuccess = function () {
                var db = req.result;
                /* Another tab upgrading the database must not be blocked by
                   this one holding it open. */
                db.onversionchange = function () { db.close(); dbPromise = null; };
                resolve(db);
            };
            req.onerror = function () { dbPromise = null; resolve(null); };
            req.onblocked = function () { dbPromise = null; resolve(null); };
        } catch (e) {
            dbPromise = null;
            resolve(null);
        }
    });
    return dbPromise;
}

/* Runs work in one transaction and resolves with what it chose to return
   once the transaction has completed - or null if anything failed. */
function run(stores: string[], mode: string, work: (tx: any) => () => any): Promise<any> {
    return openDb().then(function (db: any) {
        if (!db) { return null; }
        return new Promise(function (resolve) {
            try {
                var tx = db.transaction(stores, mode);
                var result = work(tx);
                tx.oncomplete = function () { resolve(result ? result() : null); };
                tx.onerror = function () { resolve(null); };
                tx.onabort = function () { resolve(null); };
            } catch (e) {
                resolve(null);
            }
        });
    });
}

/* Deletes every piece stored under key, inside an open transaction. */
function deleteChunksIn(tx: any, key: string) {
    var cursorReq = tx.objectStore(CHUNKS).index('byKey').openCursor(key);
    cursorReq.onsuccess = function () {
        var cursor = cursorReq.result;
        if (!cursor) { return; }
        cursor.delete();
        cursor.continue();
    };
}

export function pendingKey(attemptId: number, attemptQuestionId: number): string {
    return attemptId + ':' + attemptQuestionId;
}

/* The finished answer, as one file. Its pieces are no longer needed. */
export function savePendingAnswer(answer: PendingAnswer): Promise<void> {
    return run([ANSWERS, CHUNKS], 'readwrite', function (tx) {
        tx.objectStore(ANSWERS).put(answer);
        deleteChunksIn(tx, answer.key);
        return null;
    }).then(function () { /* stored, or not - see the file comment */ });
}

/* Once the server has it - or it can never be sent. */
export function deletePendingAnswer(key: string): Promise<void> {
    return run([ANSWERS, CHUNKS], 'readwrite', function (tx) {
        tx.objectStore(ANSWERS).delete(key);
        deleteChunksIn(tx, key);
        return null;
    }).then(function () { /* removed */ });
}

export function appendRecordingChunk(chunk: RecordingChunk): Promise<void> {
    return run([CHUNKS], 'readwrite', function (tx) {
        tx.objectStore(CHUNKS).add(chunk);
        return null;
    }).then(function () { /* stored */ });
}

/* A new take of a question starts clean, so pieces of an earlier take are
   never joined onto it. */
export function clearRecordingChunks(key: string): Promise<void> {
    return run([CHUNKS], 'readwrite', function (tx) {
        deleteChunksIn(tx, key);
        return null;
    }).then(function () { /* cleared */ });
}

/* Every answer still waiting for this attempt, oldest first - finished ones,
   and ones cut short mid-recording rebuilt from their pieces. A question with
   both keeps the finished answer: it is the complete one. */
export function loadPendingAnswers(attemptId: number): Promise<PendingAnswer[]> {
    var answersReq: any = null;
    var chunksReq: any = null;

    return run([ANSWERS, CHUNKS], 'readonly', function (tx) {
        answersReq = tx.objectStore(ANSWERS).getAll();
        chunksReq = tx.objectStore(CHUNKS).getAll();
        return function () {
            return { answers: answersReq.result || [], chunks: chunksReq.result || [] };
        };
    }).then(function (found: any) {
        if (!found) { return []; }

        var list: PendingAnswer[] = found.answers.filter(function (a: PendingAnswer) {
            return a && a.attemptId === attemptId && !!a.blob;
        });
        var finished: { [key: string]: boolean } = {};
        list.forEach(function (a) { finished[a.key] = true; });

        var groups: { [key: string]: RecordingChunk[] } = {};
        found.chunks.forEach(function (c: RecordingChunk) {
            if (!c || c.attemptId !== attemptId || !c.data || finished[c.key]) { return; }
            (groups[c.key] = groups[c.key] || []).push(c);
        });

        Object.keys(groups).forEach(function (key) {
            var pieces = groups[key].sort(function (a, b) { return a.seq - b.seq; });
            /* Without its first piece the recording has no header and
               cannot be played, so it is not worth sending. */
            if (pieces[0].seq !== 0) { return; }

            /* The page went while the question was still being read: the
               candidate never began to answer, so there is no answer to
               keep. The question is asked again, as it was before the
               recording started with the question. */
            var answered = pieces.some(function (p) { return p.answering !== false; });
            if (!answered) {
                clearRecordingChunks(key);
                return;
            }

            var first = pieces[0];
            var last = pieces[pieces.length - 1];
            list.push({
                key: key,
                attemptId: first.attemptId,
                attemptQuestionId: first.attemptQuestionId,
                seconds: Math.max(1, Math.round((last.at - first.startedAt) / 1000)),
                fileName: first.fileName,
                blob: new Blob(pieces.map(function (p) { return p.data; }), { type: first.mime }),
                savedAt: first.startedAt,
                interrupted: true
            });
        });

        list.sort(function (a, b) { return a.savedAt - b.savedAt; });
        return list;
    }, function () { return []; });
}
