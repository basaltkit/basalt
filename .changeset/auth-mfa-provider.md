---
'@basaltkit/auth': minor
'@basaltkit/auth-saml': minor
---

`mfa: 'provider'` (LexFirma E29): a federated login (OAuth/OIDC per provider or on `oauthPlugin`, `SamlProvider.mfa`, `socialLogin`) can declare that the IdP enforces its own second factor and have it count as the session's — no local code is asked and `amr` is `['fed', 'mfa']`, so `requireMfa` guards and step-up checks accept it (and it survives refresh). `mfa: 'skip'` is unchanged: no code asked, `amr` stays `['fed']`. New exported type `SocialMfa`.
