// Process exit codes used by this build (issue #1 §4 "Suggested process exits"; issue #2 §4).
export const EXIT = {
  ok: 0,
  internal: 1,
  usage: 2,
  setup: 3,
  connectivity: 4,
  unsupportedPlatform: 5,
  unimplemented: 69,
  interrupted: 130,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];
