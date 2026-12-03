// Adapter for the library's baseline seed command (json-merge-shopify 1.1.0).
// The seed compares main with live-mirror path by path. Without a decisions
// file it only reports the differences. With a reviewed decisions file it
// applies the "take from live" decisions to main and writes the baseline;
// the action then runs the post-merge hooks, validates and commits as it
// does after a merge.

export interface SeedOptions {
  // Absolute path of the reviewed decisions file, or null to only report.
  decisionsFile: string | null
}

export interface SeedResult {
  // Whether decisions were applied, so there is something to commit.
  applied?: boolean
  // Human-readable list of the differences between main and live-mirror.
  report?: string
  mergedFiles?: string[]
  hasConflict?: boolean
  hasErrors?: boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  error?: any
}

export interface SeedCapableMerger {
  seed?: (options: SeedOptions) => Promise<SeedResult>
}

export interface SeedLogger {
  info(message: string): void
}

export const runSeed = async (
  merger: SeedCapableMerger,
  options: SeedOptions,
  logger: SeedLogger
): Promise<SeedResult> => {
  if (typeof merger.seed !== 'function') {
    throw new Error(
      'Seed mode needs @smartimpact-it/json-merge-shopify 1.1.0 or newer, and the bundled version has no seed command.'
    )
  }

  logger.info(
    options.decisionsFile
      ? `Seeding the merge baseline with the decisions in ${options.decisionsFile}...`
      : 'Listing the differences between main and live-mirror. No decisions file was given, so nothing is applied or committed.'
  )
  return merger.seed(options)
}
