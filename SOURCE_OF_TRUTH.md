# Winga Source Of Truth

The authoritative working copy must be the repository checkout whose Git remote points to the intended Winga repository and whose current branch and commit have been verified before any release operation.

Use the verified checkout for:

- `git status`, `git pull`, `git push`, and commits
- `npm run build:vercel`
- `npm run verify:production`
- `npm run verify:frontend-worker-routing`
- `npx wrangler deploy`

Do not deploy or commit from an older recovered snapshot, an incomplete checkout, or a directory with an unexpected `.git` state.

Run this check before production work:

```bash
npm run verify:source
```

Before deployment, confirm the repository, branch, commit SHA, clean working tree, and required acceptance checks. Production credentials must remain in the deployment secret store, not in this document or the repository.
