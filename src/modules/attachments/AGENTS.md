# Attachments (ticket files)

Photos, proof, receipts and other documents on a repair ticket, stored in private Blob Storage and opened through short lived signed links. Governing spec: [docs/specs/vrms/0017-file-upload-storage/index.md](../../../../docs/specs/vrms/0017-file-upload-storage/index.md) (its AC numbers appear in code comments and tests).

## Key files

| File | Owns |
|---|---|
| `attachments.controller.ts`, `attachments.guard.ts`, `upload.interceptor.ts` | The routes under `/vrms/repairs/:id/attachments`. `UploadAccessGuard` runs before the file interceptor, so the body is not read for a ticket the caller cannot see. `UserThrottlerGuard` limits 30 uploads a minute per signed in user, counted per replica |
| `attachments.service.ts` | List, upload, move and remove, and the error order (AC-12b; keep it when adding a check). Upload, remove and move lock the ticket row and never write to the ticket. Photos uploaded as `PHOTO` get Before or After from `workStartedAt` under that lock, unless the upload names a `group` (spec 0024) |
| `attachment-kinds.ts`, `attachment-errors.ts` | The four kinds with their accepted types, add right and costs only flag, and every error body the web reads by `code` |
| `file-sniff.ts`, `image-pipeline.ts`, `pdf-pipeline.ts`, `semaphore.ts` | The type comes from the first bytes. Images are rebuilt with sharp (JPEG and a WebP thumbnail, EXIF stripped, HEIC converted). PDFs are rebuilt with pdf-lib (scripts, embedded files, form fields and unsafe links removed). The semaphore limits concurrent rebuilds |
| `file-store.ts`, `blob-file-store.ts` | The `FileStore` seam and the only code that talks to Azure. It builds the signed links (`linkWindow`) and the `Content-Disposition` header |
| `attachment-purge.job.ts` | Purges removed files and orphan blobs, nightly plus a pass after boot, under an advisory lock |

## Conventions

- No uploaded bytes are stored unchanged. Anything new that accepts a file goes through `AttachmentsService.upload` with a new kind in `attachment-kinds.ts`, never a second upload path.
- Blobs are written before the database row and deleted again if anything after the first write fails. Keep that order on any new write path.
- Receipts and other documents are `costsOnly`: without `ticket.costs.view` they are left out of the list, their delete is 404, and their audit events are hidden (`hiddenAuditEvents` in the audit readers, which also hides `COST_UPDATE`). Use `visibleKinds()` for any new query.
- The four limits (`uploads.max_file_mb`, `uploads.max_vehicle_photos` for Before, `uploads.max_after_photos` for After, `uploads.max_documents`) come from `SettingsService` on every request, never from constants.
- What may change on a finished ticket is decided once, by `fileMayChange` in `attachments.service.ts`: nothing while locked; documents and new After photos while unlocked, with the unlock reason as the audit note. An After photo added since the current unlock (its latest `UNLOCK` audit row, read as `unlockedAt`) may be removed again by remove_any or its uploader, with its own reason (`RemoveAttachmentDto.reason`, checked by `editNote`) as the note. The list's `can` and `canRemove`/`canMove` read it too, so they never offer what the server refuses.
- A photo from a VMMS referral (spec 0052, `referralPhotoId` set) is stored by `storeReferralPhoto` under `referrals/` and put on a ticket only by `linkReferralPhotos` (`referral-photo-link.ts`), always as Before. It has its own rules: nobody moves it, only `ticket.files.remove_vmms` removes it and always with a reason, and it never counts toward a limit.
- Links are stable inside a 10 minute window so browsers can cache them. Do not add per request randomness to a link.

## Gotchas

- Set `STORAGE_CONNECTION_STRING` (Azurite, local) or `STORAGE_ACCOUNT_URL` (Azure, managed identity). With neither the app starts and every attachment route answers 503 `STORAGE_UNAVAILABLE`. Links for the browser use `STORAGE_PUBLIC_URL`.
- The shared gateway allows 26 MB bodies and a 120 s read timeout on `/vrms/` (`infra/gateway/` in the workspace, spec 0008), or large uploads would fail before they reach this module.
- `sharp` and `heic-convert` are native or heavy: a Docker image change can break them, so run the `image-pipeline` spec after any base image bump.

_Drafted by /sync from the introducing change, worth a quick human pass._
