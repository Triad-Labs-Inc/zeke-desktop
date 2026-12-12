import { Effect } from "effect";

/**
 * Those that hear about every `T` a service tells (`Live.followNotices`,
 * `DocSync.followUnsent`): each runs in the fiber that tells, so it must
 * not wait, and forks its work.
 */
export const makeFollowers = <T>() => {
  const followers: Array<(value: T) => Effect.Effect<void>> = [];
  return {
    follow: (follower: (value: T) => Effect.Effect<void>) =>
      Effect.sync(() => {
        followers.push(follower);
      }),
    tell: (value: T) => Effect.forEach(followers, (follower) => follower(value), { discard: true }),
  };
};
