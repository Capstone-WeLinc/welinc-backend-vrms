import { spawnSync } from 'node:child_process';

/**
 * AC-15: the issues' embeddings, through the existing `ai:embed-all` script, only when a key is
 * set. A failure there leaves the catch up job to finish later, so it never fails the seed.
 */
export function embedIssues() {
  if (!process.env['GEMINI_API_KEY']?.trim()) {
    console.log(
      '  Embeddings skipped: no GEMINI_API_KEY (the catch up job builds them once a key is set)\n',
    );
    return;
  }
  console.log('  Building embeddings with ai:embed-all...');
  const run = spawnSync('npm', ['run', 'ai:embed-all'], { stdio: 'inherit' });
  if (run.status !== 0) {
    console.log(
      `  ai:embed-all stopped (exit ${run.status ?? 'none'}); the catch up job fills the rest\n`,
    );
  }
}
