export { ScryptPasswordHasher, bcryptVerifier, type PasswordHasher, type PasswordVerifier } from './hashing.js'
export { PasswordPolicyError, passwordSchema } from './password-policy.js'
export {
  signJwt,
  verifyJwt,
  TokenInvalidError,
  TokenExpiredError,
  type JwtClaims,
} from './jwt.js'
export {
  MemoryUserSource,
  MemorySessionStore,
  MemoryRefreshTokenStore,
  MemoryAuthTokenStore,
  MemoryApiKeyStore,
  MemoryMfaStore,
  MemoryTokenVersionStore,
  MemoryAccountLinkStore,
  type AccountLink,
  type AccountLinkStore,
  type TokenVersionStore,
  type AuthUser,
  type PublicUser,
  type UserSource,
  type UserPatch,
  type NewUser,
  type SessionStore,
  type SessionRecord,
  type RefreshTokenStore,
  type RefreshRecord,
  type AuthTokenStore,
  type AuthTokenRecord,
  type AuthTokenPurpose,
  type ApiKeyStore,
  type ApiKeyRecord,
  type ApiKeyInfo,
  type ApiKeyFilter,
  type ApiKeyPatch,
  type ApiKeyUpdateOptions,
  type MfaStore,
  type MfaRecord,
} from './stores.js'

declare module '@basaltkit/http' {
  interface RouteMeta {
    /** `true` requires a session; `false` opts a route out. */
    auth?: boolean
    /**
     * `true`: the route requires a credential obtained with a second factor
     * (step-up). `false`: exempt from `authPlugin({ requireMfa })`.
     */
    mfa?: boolean
    /**
     * The route is about the caller's own account (sign-in, profile, MFA,
     * accepting an invitation), not a tenant's data: tenant-membership guards
     * (`@basaltkit/teams`' `tenantMembershipPlugin`) let non-members through.
     */
    account?: boolean
  }
}

export {
  Auth,
  publicUser,
  InvalidCredentialsError,
  EmailTakenError,
  WeakJwtSecretError,
  SessionCookieConfigError,
  SessionIdleConfigError,
  RefreshInvalidError,
  RefreshReusedError,
  AuthRequiredError,
  AuthTokenInvalidError,
  AuthAccountNotFoundError,
  UserUpdateUnsupportedError,
  MfaRequiredError,
  MfaStepUpRequiredError,
  MfaEnrollmentRequiredError,
  MfaInvalidCodeError,
  MfaNotEnrolledError,
  MfaAlreadyEnabledError,
  SocialLinkRefusedError,
  AccountLinkConflictError,
  AccountEmailAmbiguousError,
  RegistrationClosedError,
  AccountDisabledError,
  UnknownSessionProfileError,
  type SessionProfile,
  SignInMethodNotAllowedError,
  type SignInMethod,
  type SignInAttempt,
  canonicalEmail,
  loginThrottleKey,
  type AuthOptions,
  type AuthTransactionRunner,
  type SocialMfa,
  type RegisterPolicy,
  type SessionCookieOptions,
  type TokenPair,
} from './auth.js'
export {
  base32Encode,
  base32Decode,
  generateTotpSecret,
  totp,
  verifyTotp,
  matchTotpStep,
  otpauthUri,
  type TotpOptions,
  type VerifyTotpOptions,
  type OtpauthUriInput,
} from './totp.js'
export {
  SecretBox,
  SecretBoxKeyError,
  SecretUnreadableError,
  type SecretBoxKey,
  type SecretBoxOptions,
  type SecretBoxLegacyOptions,
  type SecretContext,
} from './secret-box.js'
export { authPlugin, AUTH, CsrfRejectedError, type AuthPluginOptions, type CsrfOptions } from './plugin.js'
export {
  tenantBoundTokens,
  RESERVED_TOKEN_CLAIMS,
  ReservedTokenClaimError,
  TokenClaimsRejectedError,
  type TenantBoundTokensOptions,
  type TokenClaimsContext,
  type TokenClaimsFn,
  type TokenClaimsReason,
  type VerifyClaimsFn,
} from './token-claims.js'
export {
  ApiKeys,
  ApiKeyExpirationError,
  ApiKeyOptionsError,
  ApiKeyNotFoundError,
  ApiKeyInputError,
  ApiKeyConflictError,
  ApiKeyStoreUnsupportedError,
  ApiKeyIpNotAllowedError,
  DEFAULT_API_KEY_TOUCH_EVERY_MS,
  MAX_API_KEY_ROTATION_GRACE_MS,
  API_KEY_ALLOWED_IPS_MAX,
  API_KEY_META_LIMITS,
  ScopeRequiredError,
  scopesSatisfy,
  type ApiKeysOptions,
  type IssueApiKeyInput,
  type UpdateApiKeyInput,
  type RotateApiKeyOptions,
  type ListApiKeysOptions,
  type AuthenticateApiKeyOptions,
  type ApiKeyAuthResult,
  type ApiKeyUpdatedField,
  type ApiKeyContext,
} from './apikeys.js'
export {
  apiKeysPlugin,
  API_KEYS,
  ApiKeyTenantMismatchError,
  ApiKeyNotAllowedError,
  ApiKeyAmbiguousError,
  ApiKeyInvalidError,
  ApiKeyRequiredError,
  type ApiKeysPluginOptions,
} from './apikeys-plugin.js'
export {
  authRoutes,
  apiKeyRoutes,
  mfaRoutes,
  DEFAULT_AUTH_RATE_LIMIT,
  ACCOUNT_META,
  MAX_EMAIL_LENGTH,
  MAX_PASSWORD_LENGTH,
  type AuthRoutesOptions,
  type PackageRoutesOptions,
  type MfaRoutesOptions,
  type AuthRouteGroup,
  type PasswordPolicy,
  type RegisterOption,
} from './routes.js'
export {
  OAuth,
  googleProvider,
  githubProvider,
  oidcProvider,
  discoverOidcProvider,
  discoverOidcConfig,
  discoverOidcEndpoints,
  type OidcEndpoints,
  type OidcConfig,
  type OidcDiscoveryInput,
  stripTrailingSlashes,
  OAuthProviderUnknownError,
  OAuthStateInvalidError,
  OAuthDeniedError,
  OAuthCallbackInvalidError,
  OAuthExchangeError,
  OAuthProviderConfigError,
  type OAuthProvider,
  type OAuthProfile,
  type OAuthOptions,
} from './oauth.js'
export {
  oauthPlugin,
  oauthRoutes,
  federatedLogin,
  federatedFailure,
  handleFederatedFailure,
  type FederatedFailureHook,
  type FederatedFailureInfo,
  OAUTH,
  OAUTH_SERVICES,
  type OAuthServices,
  type OAuthPluginOptions,
  type OAuthRoutesOptions,
} from './oauth-plugin.js'
export { CallbackHostRefusedError, deliverLogin, type CallbackBase, type LoginDelivery } from './login-delivery.js'
export {
  LoginThrottle,
  MemoryThrottleStore,
  AccountLockedError,
  type LoginThrottleOptions,
  type LoginLockout,
  type MemoryThrottleStoreOptions,
  type ThrottleStore,
  type ThrottleWindow,
} from './throttle.js'
export { RedisThrottleStore, type RedisThrottleClient, type RedisThrottleStoreOptions } from './redis-throttle.js'

export {
  WebAuthnService,
  MemoryPasskeyStore,
  MemoryWebAuthnChallengeStore,
  WebAuthnChallengeError,
  WebAuthnVerificationError,
  PasskeyNotFoundError,
  PasskeyClonedError,
  PasskeyStoreOutdatedError,
  PasskeyExistsError,
  WebAuthnSubjectMismatchError,
  type PasskeyCredential,
  type StoredChallenge,
  type PasskeyStore,
  type WebAuthnChallengeStore,
  type WebAuthnVerifier,
  type VerifyRegistrationInput,
  type VerifiedRegistration,
  type VerifyAuthenticationInput,
  type VerifiedAuthentication,
  type WebAuthnConfig,
  type WebAuthnServiceOptions,
  type RegistrationOptions,
  type AuthenticationOptions,
} from './webauthn.js'
export { webauthnPlugin, WEBAUTHN, type WebAuthnPluginOptions } from './webauthn-plugin.js'
export { PerTenant, type PerTenantOptions, type ProvidersSource } from './per-tenant.js'
export {
  OneTimeCodes,
  MemoryOneTimeCodeStore,
  type OneTimeCodeStore,
  type OneTimeCodeRecord,
  type OneTimeCodesOptions,
} from './one-time-codes.js'
