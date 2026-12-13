/** JSON contracts shared by the route implementation and framework-free client. */
import type { Grant, NewGrant, GrantPatch, Subject } from './types.js';
import type { GrantActivity, StoredEvent } from './store.js';
import type { Whoami } from '../client/identity.js';
export type { Grant, Subject } from './types.js';
/**
 * `?key=-` (under any accepted `keyParam`) on any URL: sign this browser out of its share-link session (never an
 * email sign-in), then land on the same URL without it. A real key is 32 base64url characters, so this can't be one.
 */
export declare const CLEAR_KEY = "-";
export type { GrantActivity, StoredEvent, AllowEntry } from './store.js';
export type { Whoami } from '../client/identity.js';
export interface MintInput extends Omit<NewGrant, 'subject' | 'createdBy' | 'expiresAt'> {
    subjectName?: string;
    /** Avatar reference copied by the server; null suppresses the default Gravatar. */
    avatar?: string | null;
    expiresInS?: number | null;
    allowlist?: boolean;
}
export interface GrantUpdateInput extends Omit<GrantPatch, 'subject'> {
    subjectName?: string | null;
    avatar?: string | null;
    /** With a non-null `email`: also put that address on the allowlist, as minting with `allowlist: true` does. */
    allowlist?: boolean;
}
export interface AllowedForLink {
    email: string;
    status: 'added' | 'widened' | 'already';
}
/** One login a browser holds, in a gate's retained mode. Display only: `id` selects it, and is no credential. */
export interface AccountView {
    id: string;
    /** A verified email sign-in, or a share link (`grant`): never shown as each other. */
    kind: 'sso' | 'grant';
    email: string | null;
    subject: Subject | null;
    /** An anonymous link: `email` and `subject` are withheld; `pseudonym` is its stable stand-in name. */
    anon?: true;
    pseudonym?: string;
    active: boolean;
    /** When this login stops working here (epoch s). */
    expiresAt: number;
}
/** A share link opened while another login was active, held for the person to switch to. */
export interface IncomingView {
    id: string;
    email: string | null;
    subject: Subject | null;
    /** See `AccountView.anon`. */
    anon?: true;
    pseudonym?: string;
    /** When the offer lapses (epoch s); the link must be opened again after. */
    expiresAt: number;
}
/** `GET <base>/accounts` and the account mutations. `selection` goes back as `X-OA-Selection-Context`. */
export interface AccountsResponse {
    selection: string;
    active: string | null;
    accounts: AccountView[];
    incoming: IncomingView[];
}
export interface MintResponse {
    grant: Grant;
    token: string;
    allowed?: AllowedForLink;
}
export interface UpdateResponse {
    grant: Grant;
    allowed?: AllowedForLink;
}
export interface GrantsResponse {
    grants: Grant[];
}
export interface GrantResponse {
    grant: Grant;
}
export interface OkResponse {
    ok: boolean;
}
export interface RotateInput {
    endSessions?: boolean;
    /** Keep the new key, sealed (default: kept if the old one was). */
    keepToken?: boolean;
}
/** `GET /grants/:id/token`: a kept link's key, for staff to copy the link again. */
export interface TokenResponse {
    id: string;
    token: string;
}
/** `PUT /grants/:id/token`: keep this link's current key without rotating it. */
export interface KeepTokenInput {
    token: string;
}
export interface RotateResponse {
    id: string;
    token: string;
}
export interface GrantListInput {
    active?: boolean;
}
export interface LogInput {
    grant?: string;
    limit?: number;
}
export interface LogResponse {
    events: StoredEvent[];
}
/** A route's successful response, used to check both ends of the wire. */
export interface AuthResponses {
    whoami: Whoami;
    logout: OkResponse;
    mint: MintResponse;
    list: GrantsResponse;
    update: UpdateResponse;
    accounts: AccountsResponse;
    revoke: OkResponse;
    revokeSignIn: OkResponse;
    disable: OkResponse;
    enable: OkResponse;
    rotate: RotateResponse;
    token: TokenResponse;
    keep: OkResponse;
    forget: OkResponse;
    activity: GrantActivity;
    log: LogResponse;
}
