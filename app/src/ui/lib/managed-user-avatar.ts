import { API } from '../../lib/api'
import { isAttributableEmailFor } from '../../lib/email'
import {
  Account,
  isEnterpriseManagedUser,
  isSameAccount,
} from '../../models/account'
import { IAvatarUser, IAvatarUserCommit } from '../../models/avatar'
import { ExpiringOperationCache } from './expiring-operation-cache'
import noop from 'lodash/noop'

/**
 * The outcome of attempting to find the avatar for a user on behalf of an
 * Enterprise Managed User account.
 *
 * - `resolved`: we know the avatar URL of the user
 * - `pending`: we don't know yet but the host can be asked, see
 *              `resolveManagedUserAvatar`
 * - `unknown`: we can't tell and callers should fall back to other means of
 *              finding an avatar
 */
export type ManagedUserAvatar =
  | { readonly kind: 'resolved'; readonly avatarURL: string }
  | { readonly kind: 'pending' }
  | { readonly kind: 'unknown' }

const Pending: ManagedUserAvatar = { kind: 'pending' }
const Unknown: ManagedUserAvatar = { kind: 'unknown' }

/**
 * How long to wait before asking again about a commit which couldn't be
 * found, or about any commit in a repository which couldn't be reached.
 * Commits go missing when they've yet to be pushed so we do want to retry
 * eventually.
 */
const RetryLimit = 5 * 60 * 1000

/**
 * How long to remember that an email address doesn't belong to any user
 * before asking again, in case the address has since been added to an
 * account.
 */
const UnattributedEmailRetryLimit = 60 * 60 * 1000

interface IAttributedEmail {
  readonly avatarURL: string | null
  readonly expiresAt: number
}

/**
 * The avatars that the host has attributed commit email addresses to.
 *
 * Keyed on repository owner as well as email address since the user an email
 * address resolves to depends on who's asking: the same address can belong
 * to a managed user in one enterprise and a personal account outside of it.
 */
const attributedEmails = new Map<string, IAttributedEmail>()

const getEmailKey = (endpoint: string, owner: string, email: string) =>
  `${endpoint}/${owner}:${email}`.toLowerCase()

const getManagedUserAccounts = (
  endpoint: string,
  accounts: ReadonlyArray<Account>
) => accounts.filter(a => a.endpoint === endpoint && isEnterpriseManagedUser(a))

/**
 * Get the account to ask about a commit with: the one that the commit's
 * repository is assigned to, provided that it's a managed user.
 *
 * With both a personal and a managed account signed in we'd otherwise ask
 * about the personal account's repositories too, none of which a managed
 * user gets to see.
 */
function getAccountForCommit(
  endpoint: string,
  { accountLogin: login }: IAvatarUserCommit,
  accounts: ReadonlyArray<Account>
) {
  return login === undefined
    ? undefined
    : getManagedUserAccounts(endpoint, accounts).find(a =>
        isSameAccount(a, { endpoint, login })
      )
}

/**
 * How many lookups in a row have to fail before we give up on a repository
 * for a while. A lone failure is more likely to be a hiccup than a repository
 * we can't reach and it mustn't undo the lookups succeeding around it.
 */
const MaxLookupFailures = 3

interface IFailedRepository {
  /** The number of lookups that have failed since one last succeeded */
  readonly failures: number

  /** When (in milliseconds since the epoch) it's okay to try again */
  readonly retryAt: number
}

/**
 * The repositories that we've been unable to reach.
 *
 * Without this we'd go on to ask about every single commit in a repository
 * that the account has lost access to, or while we're offline.
 */
const failedRepositories = new Map<string, IFailedRepository>()

const getRepositoryKey = (endpoint: string, commit: IAvatarUserCommit) =>
  `${endpoint}/${commit.owner}/${commit.name}`.toLowerCase()

function isRepositoryUnreachable(endpoint: string, commit: IAvatarUserCommit) {
  const failed = failedRepositories.get(getRepositoryKey(endpoint, commit))

  // The failures are kept once it's time to try again so that it only takes
  // one more of them to put the repository back on hold.
  return (
    failed !== undefined &&
    failed.failures >= MaxLookupFailures &&
    failed.retryAt > Date.now()
  )
}

/**
 * How many commits we'll ask about at once. Scrolling through the history of
 * a repository with lots of contributors would otherwise have us send
 * requests as fast as rows come into view, and the host limits how many
 * requests an account can have in flight.
 */
const MaxConcurrentLookups = 6

let activeLookups = 0
const queuedLookups = new Array<() => void>()

async function withLookupSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeLookups < MaxConcurrentLookups) {
    activeLookups++
  } else {
    // Whoever takes us off the queue hands their slot over to us
    await new Promise<void>(resolve => queuedLookups.push(resolve))
  }

  try {
    return await fn()
  } finally {
    // Most recent first, that's the rows most likely to still be on screen
    const next = queuedLookups.pop()

    if (next !== undefined) {
      next()
    } else {
      activeLookups--
    }
  }
}

interface ICommitLookup {
  readonly endpoint: string
  readonly commit: IAvatarUserCommit
  readonly accounts: ReadonlyArray<Account>
}

interface ICommitLookupResult {
  /** Whether the host knew about the commit */
  readonly found: boolean

  /** When (in milliseconds since the epoch) the commit can be asked about again */
  readonly expiresAt: number
}

/**
 * The commits we've asked the host about, oldest first. The cache can't tell
 * us what it holds so this is how we find the results that have expired.
 */
const completedLookups = new Array<ICommitLookup>()

/**
 * Tracks which commits we've asked the host about. The identities themselves
 * end up in `attributedEmails`.
 *
 * Results are expired by comparing timestamps rather than by letting the cache
 * schedule their removal since we'd otherwise have one timer per commit. See
 * `pruneExpiredLookups` for what becomes of the ones never asked about again.
 */
const commitLookups = new ExpiringOperationCache<
  ICommitLookup,
  ICommitLookupResult
>(
  ({ endpoint, commit: { owner, name, sha } }) =>
    `${endpoint}/${owner}/${name}@${sha}`.toLowerCase(),
  lookup =>
    withLookupSlot(() => lookUpCommit(lookup)).finally(() =>
      completedLookups.push(lookup)
    )
)

async function lookUpCommit({
  endpoint,
  commit,
  accounts,
}: ICommitLookup): Promise<ICommitLookupResult> {
  const { owner, name, sha } = commit
  const repositoryKey = getRepositoryKey(endpoint, commit)
  const account = getAccountForCommit(endpoint, commit, accounts)

  // We may have given up on the repository while waiting for our turn
  if (account === undefined || isRepositoryUnreachable(endpoint, commit)) {
    return { found: false, expiresAt: Date.now() + RetryLimit }
  }

  const identities = await API.fromAccount(account)
    .fetchCommitIdentities(owner, name, sha)
    .then(x => {
      failedRepositories.delete(repositoryKey)
      return x
    })
    .catch(() => {
      const failures =
        (failedRepositories.get(repositoryKey)?.failures ?? 0) + 1
      failedRepositories.set(repositoryKey, {
        failures,
        retryAt: Date.now() + RetryLimit,
      })
      return null
    })

  for (const { email, avatarURL } of identities ?? []) {
    attributedEmails.set(getEmailKey(endpoint, owner, email), {
      avatarURL,
      expiresAt:
        avatarURL === null
          ? Date.now() + UnattributedEmailRetryLimit
          : Infinity,
    })
  }

  // A failed lookup has to be remembered just like a missing commit or
  // we'd be left waiting on an answer that's never going to come.
  return { found: identities !== null, expiresAt: Date.now() + RetryLimit }
}

/** Whether we're yet to ask the host about the commit (or it's time to ask again) */
function canLookUpCommit(lookup: ICommitLookup) {
  const result = commitLookups.tryGet(lookup)

  if (result !== undefined && result.expiresAt <= Date.now()) {
    commitLookups.delete(lookup)
    return true
  }

  return result === undefined
}

/**
 * Synchronously attempt to find the avatar of a user on behalf of the
 * Enterprise Managed User accounts (if any) signed in to the user's
 * endpoint.
 *
 * Managed users can't be found using the email avatar lookup that we rely
 * on for everyone else. That lookup is unauthenticated and managed users
 * aren't visible outside of their enterprise so at best it yields a
 * placeholder and at worst it yields the avatar of an unrelated personal
 * account sharing the same email address.
 */
export function getManagedUserAvatar(
  user: IAvatarUser,
  accounts: ReadonlyArray<Account>
): ManagedUserAvatar {
  const { endpoint, email, commit } = user

  if (user.avatarURL !== undefined || endpoint === null) {
    return Unknown
  }

  const managedAccounts = getManagedUserAccounts(endpoint, accounts)

  if (managedAccounts.length === 0) {
    return Unknown
  }

  const account = managedAccounts.find(a => isAttributableEmailFor(a, email))

  if (account && account.avatarURL.length > 0) {
    return { kind: 'resolved', avatarURL: account.avatarURL }
  }

  if (commit === undefined) {
    return Unknown
  }

  const key = getEmailKey(endpoint, commit.owner, email)
  const attributed = attributedEmails.get(key)

  if (attributed !== undefined && attributed.expiresAt > Date.now()) {
    return attributed.avatarURL === null
      ? Unknown
      : { kind: 'resolved', avatarURL: attributed.avatarURL }
  }

  if (
    getAccountForCommit(endpoint, commit, accounts) === undefined ||
    isRepositoryUnreachable(endpoint, commit)
  ) {
    return Unknown
  }

  // Once we've asked about a commit there's nothing more to learn from it
  // (for a while), either it couldn't be found or its identities are in
  // attributedEmails already.
  return canLookUpCommit({ endpoint, commit, accounts }) ? Pending : Unknown
}

/**
 * The email addresses (see getEmailKey) that we're currently waiting to hear
 * back about. A list of commits tends to have far fewer authors than commits
 * so this lets us ask about one commit per author rather than all of them.
 */
const inFlightEmails = new Map<string, Promise<void>>()

/** When (in milliseconds since the epoch) it's time to prune again */
let pruneAt = 0

/**
 * Let go of everything that's expired. Most commits are only ever asked about
 * once, and nothing else removes those, so we'd otherwise hold on to a little
 * more for every commit scrolled past for as long as the app is running.
 *
 * Avatars that have been resolved don't expire and are kept.
 */
function pruneExpiredLookups() {
  const now = Date.now()

  if (now < pruneAt) {
    return
  }

  pruneAt = now + RetryLimit

  while (completedLookups.length > 0) {
    const result = commitLookups.tryGet(completedLookups[0])

    // They all last as long as each other so the rest are yet to expire too
    if (result !== undefined && result.expiresAt > now) {
      break
    }

    // No result means the commit is being asked about again, leave that be
    if (result !== undefined) {
      commitLookups.delete(completedLookups[0])
    }

    completedLookups.shift()
  }

  for (const [key, { expiresAt }] of attributedEmails) {
    if (expiresAt <= now) {
      attributedEmails.delete(key)
    }
  }

  for (const [key, { retryAt }] of failedRepositories) {
    // A repository that we've only just stopped holding off on needs its
    // failures for a while longer, see isRepositoryUnreachable.
    if (retryAt + RetryLimit <= now) {
      failedRepositories.delete(key)
    }
  }
}

/**
 * Ask the host which users it attributes the user's commit to.
 *
 * Only does any work for users whose avatar is `pending`. The returned
 * promise never rejects and once it resolves `getManagedUserAvatar` returns
 * a definitive answer for the user.
 */
export async function resolveManagedUserAvatar(
  user: IAvatarUser,
  accounts: ReadonlyArray<Account>
): Promise<void> {
  const { endpoint, email, commit } = user

  if (
    endpoint === null ||
    commit === undefined ||
    getManagedUserAvatar(user, accounts).kind !== 'pending'
  ) {
    return
  }

  const key = getEmailKey(endpoint, commit.owner, email)
  const inFlight = inFlightEmails.get(key)

  if (inFlight !== undefined) {
    // Someone's already asking about this email address using another
    // commit. That will usually settle it for us too but if their commit
    // couldn't be found we'll need to go on and ask about ours.
    await inFlight
    return resolveManagedUserAvatar(user, accounts)
  }

  pruneExpiredLookups()

  const lookup = commitLookups
    .get({ endpoint, commit, accounts })
    .then(({ found }) => {
      const attributed = attributedEmails.get(key)

      // The host may not see the same identities in a commit as we do (it
      // parses co-author trailers on its own terms for one). Treat an email
      // address it didn't mention as unattributed so we don't keep asking
      // about it for every commit it appears in.
      if (
        found &&
        (attributed === undefined || attributed.expiresAt <= Date.now())
      ) {
        attributedEmails.set(key, {
          avatarURL: null,
          expiresAt: Date.now() + UnattributedEmailRetryLimit,
        })
      }
    })
    .catch(noop)
    .finally(() => inFlightEmails.delete(key))

  inFlightEmails.set(key, lookup)

  return lookup
}
