import * as fs from 'fs'

// Adapter for the baseline seed of @smartimpact-it/json-merge-shopify 1.1.0.
// Without a decisions file, the action plans the seed: it reports the
// differences between main and live-mirror and a decisions template, and
// commits nothing. With a reviewed decisions file, the library applies it
// and stages the result; the action then runs the post-merge hooks,
// validates and commits, as it does after a merge.
//
// Both planSeed() and applySeed() throw when they refuse: a dirty work tree
// (untracked files included, so a decisions file inside the repository
// must be committed), an undecided or stale decision, or unreadable JSON.

export interface SeedPlan {
  mainHead?: string
  liveHead?: string
  files?: string[]
  differences?: unknown[]
}

export interface SeedResult {
  hasCommitted?: boolean
  // Theme and baseline files the seed changed.
  changedFiles?: string[]
  // Theme files only.
  mergedFiles?: string[]
  taken?: unknown
  kept?: unknown
  mainHead?: string
  liveHead?: string
}

// GitMerger methods added in 1.1.0.
export interface SeedCapableMerger {
  planSeed?: () => Promise<SeedPlan>
  applySeed?: (
    decisions: unknown,
    beforeWrite?: () => Promise<void>
  ) => Promise<SeedResult>
}

// Module exports added in 1.1.0.
export interface SeedLibrary {
  formatSeedPlan?: (plan: SeedPlan) => string
  seedDecisionsTemplate?: (plan: SeedPlan) => unknown
}

export interface SeedLogger {
  info(message: string): void
}

export interface SeedPlanReport {
  plan: SeedPlan
  // The human-readable differences, path by path and key by key.
  report: string
  // JSON for the decisions file, with every decision still null.
  decisionsTemplate: string
}

const unsupported = (): Error =>
  new Error(
    'Seed mode needs @smartimpact-it/json-merge-shopify 1.1.0 or newer, and the bundled version has no seed command.'
  )

const getErrorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message
  return String(error)
}

export const planSeed = async (
  merger: SeedCapableMerger,
  library: SeedLibrary,
  logger: SeedLogger
): Promise<SeedPlanReport> => {
  if (
    typeof merger.planSeed !== 'function' ||
    typeof library.formatSeedPlan !== 'function' ||
    typeof library.seedDecisionsTemplate !== 'function'
  ) {
    throw unsupported()
  }

  logger.info(
    'Listing the differences between main and live-mirror. No decisions file was given, so nothing is applied or committed.'
  )
  const plan = await merger.planSeed()
  const template = library.seedDecisionsTemplate(plan)
  return {
    plan,
    report: library.formatSeedPlan(plan),
    decisionsTemplate:
      typeof template === 'string'
        ? template
        : JSON.stringify(template, null, 2)
  }
}

export const readSeedDecisions = (file: string): unknown => {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(
      `Could not read the seed decisions file ${file}: ${getErrorMessage(
        error
      )}`
    )
  }

  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(
      `The seed decisions file ${file} is not valid JSON: ${getErrorMessage(
        error
      )}`
    )
  }
}

export const applySeed = async (
  merger: SeedCapableMerger,
  decisionsFile: string,
  logger: SeedLogger,
  beforeWrite?: () => Promise<void>
): Promise<SeedResult> => {
  if (typeof merger.applySeed !== 'function') {
    throw unsupported()
  }

  const decisions = readSeedDecisions(decisionsFile)
  logger.info(
    `Seeding the merge baseline with the decisions in ${decisionsFile}...`
  )
  return merger.applySeed(decisions, beforeWrite)
}
