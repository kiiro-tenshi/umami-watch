# Google Cloud cost reductions

## Applied on 29 November 2026

- Destroyed 12 disabled secret versions. All enabled versions were retained.
- Enabled `docs/artifact-cleanup-policy.json` on project `umami-stream`, repository
  `gcr.io`, location `us`. The inventory preview retained 15 artifact versions and
  identified 305 eligible versions for deletion. Storage shrinks after Google's
  background cleanup, normally within approximately a day; the preview is not a
  receipt that deletion has completed.
- Cleanup deletes tagged and untagged `umami-watch` artifacts older than 14 days,
  except the newest 15 versions, `latest` and `retain-` tag prefixes, and the three
  pinned production/rollback digests. Artifact versions include build provenance,
  so 15 versions does not mean 15 runnable releases. The three pins were verified
  against Cloud Run revisions 00119, 00118, and 00117.
- Cloud Run remains at zero minimum instances with the existing CPU, memory,
  session affinity, and connection behavior.

## Required: set six Cloud Build substitutions, then release

Google rejected both CLI and API trigger updates with `INVALID_ARGUMENT`; the
trigger is unchanged. Before releasing this configuration:

1. Open [Cloud Build triggers in umami-stream](https://console.cloud.google.com/cloud-build/triggers?project=umami-stream).
2. Edit `deploy-on-tag` (global region).
3. Copy all six key/value entries from
   [cloud-build-public-substitutions.json](cloud-build-public-substitutions.json)
   into its substitution variables. These are public client configuration and
   the allowed origin; the file contains no private service-account or Turnstile
   secret. Replace the existing placeholder `_VITE_API_BASE_URL` with the file's
   actual value. Preserve the other existing substitutions and save.
4. Commit/push the repository changes through the normal workflow, then create a
   new release tag. Confirm Cloud Build succeeds and Cloud Run serves the new
   revision. Check sign-in, room creation/joining, and watch-party chat.
5. Preview the remaining public-secret cleanup from the repository root:

   ```powershell
   python scripts/cleanup-migrated-config.py
   ```

6. After the checks and preview pass, permanently remove those eight public secrets:

   ```powershell
   python scripts/cleanup-migrated-config.py --apply
   ```

The cleanup script refuses to proceed if the trigger values differ or a serving
or tagged revision still references a migrated secret. Old revisions that used
these secrets cannot simply be switched back into traffic after deletion. To
roll back, redeploy a retained image using the ordinary environment variables
it supports and the remaining private secrets. Images before the migration expect
`FIREBASE_PROJECT_ID`, `FIREBASE_STORAGE_BUCKET`, and `ALLOWED_ORIGINS`. The updated
image also accepts the `PUBLIC_` versions of these variables. Do not rerun an older release's build config
that still expects the deleted public secrets.

After removing these eight secrets, the audited inventory has six billable active
versions left: one each for `FIREBASE_SERVICE_ACCOUNT`, `TURNSTILE_SECRET_KEY`,
`VITE_TMDB_API_KEY`, and `VITE_GIPHY_API_KEY`, plus two for `ANIWATCH_API_URL`.
That fits the six-version free storage allowance if other projects on the same
billing account do not consume it. Access operations have a separate allowance.
ANIWATCH versions are retained because their external consumers were not audited.

## Firebase changes

No Firebase console, authentication provider, domain, or Firestore rules changes
are required for the reductions above. The Firebase project is `umami-watch`;
the hosting/billing project is `umami-stream`.

Replacing the stored Firebase service-account key is optional and deferred. The
signed-in account cannot read/manage IAM on `umami-watch`. To enable keyless
access, an administrator of that Firebase project's GCP IAM must grant
`roles/datastore.user` (Cloud Datastore User) to
`338990119559-compute@developer.gserviceaccount.com`. The current server uses
Firestore and verifies Firebase ID tokens; it does not administer Auth users or
use Cloud Storage. Recheck permissions if that changes.

After that grant, deploy a revision without the `/run/secrets/firebase-sa.json`
mount and without `GOOGLE_APPLICATION_CREDENTIALS`. Retain `PUBLIC_FIREBASE_PROJECT_ID`
and `PUBLIC_FIREBASE_STORAGE_BUCKET`. The server already supports Application Default
Credentials. Validate sign-in and authenticated Firestore reads/writes before
removing the old secret or revoking its original IAM service-account key. Deleting
the Secret Manager copy alone does not revoke the key. This extra migration is
not necessary to reach six stored versions.

## References

- [Secret Manager pricing](https://cloud.google.com/secret-manager/pricing)
- [Artifact Registry cleanup policies](https://docs.cloud.google.com/artifact-registry/docs/repositories/cleanup-policy)
- [Cloud Run service identity](https://docs.cloud.google.com/run/docs/securing/service-identity)
