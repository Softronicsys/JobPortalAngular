import { Injectable } from '@angular/core';
import { HttpBackend, HttpClient } from '@angular/common/http';
import { Observable, of } from 'rxjs';
import { catchError, finalize, map, shareReplay } from 'rxjs/operators';
import { AppConfigService } from '@app/Service/app-config.service';

@Injectable({
    providedIn: 'root'
})
export class JobPortalSessionService {
    private refreshHttp: HttpClient;
    private refreshRequest: Observable<any>;

    constructor(handler: HttpBackend, private _config: AppConfigService) {
        this.refreshHttp = new HttpClient(handler);
    }

    refreshAccessToken(sourceUrl?: string): Observable<any> {
        if (this.refreshRequest) {
            return this.refreshRequest;
        }

        var refreshUrl = this.getRefreshUrl(sourceUrl);
        this.refreshRequest = this.refreshHttp.post<any>(refreshUrl, {}, {
            withCredentials: true
        }).pipe(
            map((response) => {
                if (response && response.AccessToken) {
                    localStorage.setItem('AccessToken', response.AccessToken);
                    localStorage.setItem('AccessTokenExpiresUtc', response.AccessTokenExpiresUtc || '');
                    this.storeApplicantContext(response);
                }
                return response;
            }),
            finalize(() => {
                this.refreshRequest = null;
            }),
            shareReplay(1)
        );

        return this.refreshRequest;
    }

    /* Who is signed in, or '' for nobody. A saved token alone proves nothing:
       it stays in storage long after the session behind it has ended. One
       that has run out is renewed if the session is still alive, and counts
       as signed out if it is not. */
    whoIsSignedIn(): Observable<string> {
        try {
            if (!localStorage.getItem('AccessToken')) { return of(''); }

            var expires = new Date(localStorage.getItem('AccessTokenExpiresUtc') || '').getTime();
            if (isNaN(expires) || expires > Date.now()) { return of(this.savedName()); }
        } catch (e) {
            /* Storage can be blocked in a private window. */
            return of('');
        }

        return this.refreshAccessToken().pipe(
            map(response => response && response.AccessToken ? this.savedName() : ''),
            catchError(() => of('')));
    }

    /* UserName is cleared by the Home and Sign up links, so it falls back to
       the login record they leave alone. */
    private savedName(): string {
        var group = (localStorage.getItem('LastLoginId') || '').split(',')[1];
        var login = ((group && localStorage.getItem(group)) || '').split(',');
        return localStorage.getItem('UserName') || login[5] || localStorage.getItem('Email') || login[4] || '';
    }

    private getRefreshUrl(sourceUrl?: string): string {
        if (sourceUrl) {
            var url = new URL(sourceUrl, window.location.origin);
            return url.href.substring(0, url.href.lastIndexOf('/') + 1) + 'Auth/Refresh';
        }

        return this._config.environment.baseUrl + 'Auth/Refresh';
    }

    private storeApplicantContext(response: any) {
        if (!response || !response.AppId || !response.CompanyId || !response.Email) {
            return;
        }

        var groupCompanyId = this._config.environment.CompanyGroupID;
        var userName = response.UserName || response.Email;
        var loginValue = groupCompanyId + ',' +
            response.CompanyId + ',' +
            'false' + ',' +
            response.AppId + ',' +
            response.Email + ',' +
            userName;

        localStorage.setItem(groupCompanyId, loginValue);
        localStorage.setItem('LastLoginId', response.CompanyId + ',' + groupCompanyId);
        localStorage.setItem('AppId', response.AppId);
        localStorage.setItem('Email', response.Email);
        localStorage.setItem('UserName', userName);
    }
}
