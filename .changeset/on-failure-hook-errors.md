---
'@basaltkit/auth': minor
'@basaltkit/auth-saml': minor
---

`onFailure` that throws, or returns something that is not a code, no longer fails the request with a 500: it is logged (`console.error`, with the provider, tenant and failure code) and the failure is answered as if there were no hook — `errorRedirect` with the package's `AUTH_*` code, or the JSON error. The browser came from the IdP; a bug in the app's trail must not leave the person on a JSON page.
