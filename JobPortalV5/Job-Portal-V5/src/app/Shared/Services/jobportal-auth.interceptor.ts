import { Injectable } from '@angular/core';
import {
    HttpErrorResponse,
    HttpEvent,
    HttpHandler,
    HttpInterceptor,
    HttpRequest
} from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError, switchMap } from 'rxjs/operators';
import { JobPortalSessionService } from './jobportal-session.service';

@Injectable()
export class JobPortalAuthInterceptor implements HttpInterceptor {
    constructor(private sessionService: JobPortalSessionService) { }

    intercept(request: HttpRequest<any>, next: HttpHandler): Observable<HttpEvent<any>> {
        var authRequest = this.addAuth(request);
        return next.handle(authRequest).pipe(
            catchError((error: HttpErrorResponse) => {
                /* The interview room signs its calls with its own token. A 401
                   there means the interview has closed, not that a login ran
                   out, and the candidate may have no login at all. */
                if (!error || error.status !== 401 || this.isRefreshRequest(request.url)
                    || request.headers.has('X-Room-Token')) {
                    return throwError(error);
                }

                return this.sessionService.refreshAccessToken(request.url).pipe(
                    switchMap(() => next.handle(this.addAuth(request))),
                    catchError((refreshError) => throwError(refreshError || error))
                );
            })
        );
    }

    private addAuth(request: HttpRequest<any>): HttpRequest<any> {
        var accessToken = localStorage.getItem('AccessToken');
        var headers = request.headers;
        if (accessToken) {
            headers = headers.set('Authorization', 'Bearer ' + accessToken);
        }

        return request.clone({
            headers: headers,
            withCredentials: true
        });
    }

    private isRefreshRequest(url: string): boolean {
        return url && url.indexOf('/Auth/Refresh') !== -1;
    }
}
