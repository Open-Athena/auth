export { b64uDecodeBytes, b64uDecodeString, b64uEncode } from './core/base64.js'
export { nullAudit, requestMeta } from './core/audit.js'
export {
  DEFAULT_AVATAR_SIZE,
  InvalidImageError,
  MAX_AVATAR_DIMENSION,
  MAX_INLINE_AVATAR_BYTES,
  MAX_PREVIEW_AVATAR_BYTES,
  bytesToDataUri,
  fetchAvatar,
  githubAvatarUrl,
  gravatarUrl,
  isGithubHandle,
  isSafeAvatarUrl,
  parseAvatarRef,
  validateUploadedImage,
} from './core/avatar.js'
export type { AvatarRef, AvatarRefKind, FetchAvatarOptions, ValidatedImage } from './core/avatar.js'
export { ASSET_URI_PREFIX, assetId, assetUri } from './core/assets.js'
export type { AssetStore, StoredAsset } from './core/assets.js'
export { safeNext } from './core/next.js'
export { MAX_PROFILE_NAME, SLACK_EMOJI, cleanName, normalizeSlackEmoji } from './core/profile.js'
export type { AvatarSourceKind, Profile } from './core/profile.js'
export type { AccessEvent, AccessEventKind, AuditSink, RequestMeta } from './core/audit.js'
export { isBot, isVerifiedBot, looksAutomated, MAIL_SCANNER_NETWORKS, mailScanner, type MailScannerOptions, PREVIEW_BOTS, previewBot, type PreviewBot } from './core/bots.js'
export { renderDecisionPage } from './core/decision-page.js'
export type { DecisionPageOptions } from './core/decision-page.js'
export {
  DEFAULT_DECISION_TTL_S,
  DEFAULT_REVERSAL_WINDOW_S,
  EMAIL_LINK_ACTOR,
  mayReverse,
  mintDecisionTokens,
  readDecisionToken,
} from './core/decisions.js'
export type { DecisionLinkOptions, DecisionVerb, DecisionView, ReversalMode } from './core/decisions.js'
export { emailNotify } from './core/email.js'
export type { EmailMessage, EmailNotifyOptions, SendEmail, SendResult } from './core/email.js'
export { emailCodeAuth } from './core/email-codes.js'
export type { EmailCodeOptions, PendingAuth } from './core/email-codes.js'
export { verifyRs256Jwt } from './core/jwt.js'
export type { VerifyJwtOptions } from './core/jwt.js'
export { ALL_SCOPES, canRedeem, CLEAR_KEY, createGate, isActive, linkPreviewPage, ServiceGrantEmailError, sessionValid } from './core/gate.js'
export type {
  AuthenticationResult,
  AvatarInput,
  Gate,
  GateOptions,
  GrantEdit,
  LinkPreview,
  MintResult,
  ProfileInput,
  PutProfileResult,
  RedeemFailure,
  RedeemResult,
  RequestAccessResult,
} from './core/gate.js'
export { isSessionLossReason, sessionLossMessage } from './core/denial.js'
export type { SessionLossReason } from './core/denial.js'
export { DEFAULT_RATE_LIMIT, MAX_SUBJECT_FIELD, cleanSubject, isEmailish, noopNotify, subjectName } from './core/requests.js'
export type { AccessRequest, Notify, NotifyEvent, RateLimit, RequestStatus } from './core/requests.js'
export { authRoutes } from './core/routes.js'
export type { RouteOptions } from './core/routes.js'
export { adminPolicy, allowlistPolicy, anyEmailPolicy, domainPolicy, firstMatch } from './core/policy.js'
export type { EmailPolicy } from './core/policy.js'
export {
  DEFAULT_COOKIE_NAME,
  DEFAULT_SESSION_TTL_S,
  clearCookie,
  cookieWireName,
  emailSub,
  grantSub,
  isSecureRequest,
  parseSub,
  readCookie,
  sessionCookie,
  signSession,
  verifySession,
  verifySessionClaims,
} from './core/session.js'
export type { CookieOpts, SessionClaims } from './core/session.js'
export {
  SELECTION_CONTEXT_HEADER,
  MAX_SELECTION_CONTEXT_LENGTH,
  serializeSelectionContext,
  parseSelectionContext,
  nextSelectionVersion,
  checkSelectionContext,
} from './core/selection-context.js'
export type { SelectionContext } from './core/selection-context.js'
export type {
  AllowEntry,
  AllowlistStore,
  AuditQuery,
  GrantActivity,
  GrantDraft,
  GrantListOpts,
  GrantStore,
  PendingAuthStore,
  ProfileStore,
  RequestListOpts,
  RequestStore,
  StoredEvent,
} from './core/store.js'
export { generateId, generateToken, hashIp, hashToken } from './core/tokens.js'
export { formatScopes, hasScope, holderIdentity, parseScopes } from './core/types.js'
export { pseudonym } from './client/identity.js'
export type { Auth, Grant, NewGrant, GrantPatch, Subject } from './core/types.js'
export { RetainedLoginError, selectionConflict } from './core/retained.js'
export type { IncomingDecision, IncomingPolicy, RetainedOptions } from './core/retained.js'
export type {
  AddSession,
  EmailProof,
  CommitEmail,
  CommitEmailResult,
  RetainedBinding,
  RetainedBrowser,
  RetainedLimits,
  RetainedPending,
  RetainedSession,
  RetainedStore,
  SelectSession,
} from './core/retained-store.js'
