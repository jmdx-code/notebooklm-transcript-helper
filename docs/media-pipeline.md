# Media pipeline ownership

- WorkspacePipeline owns pause, durable row updates, extraction, translation,
  registration and deletion decisions. Results bind by rowId/runId/taskId, not index.
- FacebookImportCoordinator is the shared FB/IG/TikTok import transport. It creates
  upload sessions and reports uploaded source IDs. It never extracts or deletes.
- DriveDownloadClient only downloads files; pausing cancels pending downloads.
- Colab supervises isolated media_download_worker.py processes, with at most three
  active downloads. The extension embeds both Python sources in its bootstrap.
- Network retries live only in colabService. Storage and business failures propagate.

## Safety boundaries

Pause before source creation returns the row to pending. Once creation begins,
the binding must be persisted even if pause is requested. An uncertain creation
must not be automatically retried. Known sources remain available for inspection
and resumed extraction; pausing never deletes them. Automatic deletion remains
behind durable transcript/required translation/required registration confirmation.

Progress is transient and rate-limited to two seconds per task; it does not write
workspace storage or rebuild the grid. Download idle timeout applies only after
byte progress begins, not during extraction of the URL or postprocessing. Parsing
and postprocessing have three-minute bounds; the worker has a twenty-minute total
bound. Transport failures do not establish that a remote upload failed.

## Verification before release

Run npm run check and python tests/social_bridge_test.py. Reload the extension,
refresh NotebookLM, restart the temporary Colab backend, then test mixed providers,
pause while downloading/uploading, resume with existing sources, and the previously
failing IG/TikTok samples. Automated tests do not establish platform availability
or NotebookLM media compatibility. No automatic transcoding/fallback is added here.
