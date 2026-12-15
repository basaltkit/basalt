---
'@basaltkit/auth': minor
'@basaltkit/auth-saml': minor
---

MFA after an SSO login (LexFirma round 3). When an OAuth or SAML login reaches an account that has MFA, `MfaRequiredError` now carries a single-use, five-minute `challenge` (also in `details.challenge`), because the callback cannot ask for a code and the provider's answer cannot be replayed. Exchange it with `auth.completeMfaChallenge(challenge, code)` or the new `POST /auth/login/mfa` route in `authRoutes()`. A wrong code keeps the challenge, with the password-login throttle; a right one spends it and links the identity. `oauthRoutes` and `samlRoutes` take `mfaRedirect`, which sends the browser to a code page with `#mfa_challenge=…`. `SamlProvider` gets `mfa: 'required' | 'skip'` per IdP. A password login still answers with no challenge.
