/** What the telemetry routes and pages need to know about admins. */
export interface AdminAccess {
    /** An admin's name for the record, or the refusal to send (401 / 403). */
    requireAdmin(req: Request): Promise<{
        who: string;
    } | Response>;
    /** The signed-in admin's address, so their own visits are named; null for everyone else. */
    viewer?(req: Request): Promise<string | null>;
    /** Where a signed-out visitor to an admin page is sent (`next`: the page, a path). */
    signInUrl?(next: string): string;
    /** Sign-out: the cookies that end the admin session. */
    signOutCookies?(req: Request): Promise<string[]>;
    /** The access's own routes (the broker's start and callback): a Response, or null. */
    fetch?(req: Request): Promise<Response | null>;
    /** What's misconfigured, for the admin pages' banner: with any, nobody is admitted. */
    problems?: readonly string[];
}
/**
 * Any of `issuer`, `clientId`, `clientSecret`, `secret` or `emails` unset or empty (a Worker secret not yet set, say):
 * admin sign-in is off, nobody is admitted, and `problems` says why. Never a throw: a bad config never takes the site down.
 */
export interface BrokerAdminOptions {
    /** The broker: `https://login.hccs.dev`. */
    issuer: string | undefined;
    /** This site's client at the broker, registered with the callback `https://<site>/auth/oa/callback`. */
    clientId: string | undefined;
    clientSecret: string | undefined;
    /** Signs the admin session cookie: a random secret of its own (not the visitor-hash one). */
    secret: string | undefined;
    /** Who may read: everyone else the broker signs in is refused. */
    emails: readonly string[] | undefined;
    /** Where failed sign-ins land (`?error=oa:<why>`), and signed-in ones without a `next`: the admin pages. */
    home: string;
    /** Default `telemetry_admin`. */
    cookieName?: string;
    startPath?: string;
    callbackPath?: string;
}
/**
 * Admins signed in through the broker: its start and callback routes, an admin session on this site only, and
 * `requireAdmin` for the telemetry routes and pages. Unconfigured, it refuses everyone (503), its routes 404, and
 * `problems` says what's missing.
 */
export declare function brokerAdmin(o: BrokerAdminOptions): AdminAccess;
