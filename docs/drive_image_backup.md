# Back up images to Google Drive

## Goal
Images in notes synced through S3 only. People who sync with Google Drive get the same: images are uploaded, and other devices download them.

## Design
- **Separate folder:** images go to `FeatherNote Images`, not inside `FeatherNote`. App versions before this change read every file under `FeatherNote` as a note.
- **Finding images:** each file carries `appProperties` (`featherNoteType: image`, `imageId`). Listing uses these, so moving or renaming a file, or a second folder with the same name, does no harm.
- **Transfer:** `fetch` with a resumable upload. The `gapi` client only handles text well, and Google limits simple uploads to 5 MB.
- **Several providers:** `synchronizeImages` lists each connected image store and uploads what is missing there. One store failing does not stop the other.
- **`storedIn`** on the image record remembers which providers have confirmed the image, so an expired Drive session does not look like "only on this device".
- **Encrypted notes:** their text cannot be searched for image links. If there are encrypted notes, Drive images that no readable note uses are downloaded too.
- **Clean-up:** a local image is removed only when S3 has it, because the service worker can fetch it from S3 on demand. It has no Drive session.

## Not included
- Images are not deleted from Drive (S3 clean-up is switched off as well).
- Git does not store images.

## Steps
- [x] Drive list, upload and download functions (`src/gdrive.js`)
- [x] Image sync over several stores (`src/helpers.js`)
- [x] Pass the Drive state and update the "not backed up" message (`src/index.js`)
- [x] Test with a simulated Drive
- [ ] Test with a real Google account
