import { Commit } from './commit'
import { CommitIdentity } from './commit-identity'
import { GitAuthor } from './git-author'
import { GitHubRepository } from './github-repository'
import { isWebFlowCommitter } from '../lib/web-flow-committer'
import { parseStealthEmail } from '../lib/email'

/** The minimum properties we need in order to display a user's avatar. */
export interface IAvatarUser {
  /** The user's email. */
  readonly email: string

  /** The user's avatar URL. */
  readonly avatarURL: string | undefined

  /** The user's name. */
  readonly name: string

  /**
   * The endpoint of the repository that this user is associated with.
   * This will be https://api.github.com for GitHub.com-hosted
   * repositories, something like `https://github.example.com/api/v3`
   * for GitHub Enterprise and null for local repositories or
   * repositories hosted on non-GitHub services.
   */
  readonly endpoint: string | null

  /**
   * A commit in a private GitHub repository that the user is an author,
   * co-author, or committer of, if known.
   *
   * This lets us ask the host which user it attributes the commit to when the
   * avatar can't be looked up by email address alone.
   */
  readonly commit?: IAvatarUserCommit
}

/** A reference to a commit in a GitHub repository. */
export interface IAvatarUserCommit {
  /** The login of the owner of the GitHub repository */
  readonly owner: string

  /** The name of the GitHub repository */
  readonly name: string

  /** The SHA of the commit */
  readonly sha: string

  /**
   * The login of the account that the repository is assigned to, if any.
   *
   * More than one account can be signed in to the same endpoint and it's
   * only the repository's own that we can expect the host to let see it.
   */
  readonly accountLogin?: string
}

/**
 * Get the avatar user for an author.
 *
 * @param sha          The SHA of a commit made by the author, if there is one
 * @param accountLogin The login of the account that the repository is
 *                     assigned to, if any
 */
export function getAvatarUserFromAuthor(
  author: CommitIdentity | GitAuthor,
  gitHubRepository: GitHubRepository | null,
  sha?: string,
  accountLogin?: string | null
) {
  // The email lookup only comes up short for Enterprise Managed Users and
  // they can't contribute to public repositories. The host considers internal
  // repositories private as well.
  const commit: IAvatarUserCommit | undefined =
    gitHubRepository?.isPrivate === true && sha !== undefined
      ? {
          owner: gitHubRepository.owner.login,
          name: gitHubRepository.name,
          sha,
          ...(accountLogin ? { accountLogin } : {}),
        }
      : undefined

  return {
    email: author.email,
    name: author.name,
    endpoint: gitHubRepository === null ? null : gitHubRepository.endpoint,
    avatarURL: undefined,
    ...(commit ? { commit } : {}),
  }
}

/**
 * Attempt to look up avatars for all authors (and committer)
 * of a particular commit.
 *
 * Avatars are returned ordered, starting with the author, followed
 * by all co-authors and finally the committer (if different from
 * author and any co-author).
 *
 * @param gitHubRepository
 * @param gitHubUsers
 * @param commit
 * @param accountLogin The login of the account that the repository is
 *                     assigned to, if any
 */
export function getAvatarUsersForCommit(
  gitHubRepository: GitHubRepository | null,
  commit: Commit,
  accountLogin?: string | null
) {
  const avatarUsers = []

  const { sha } = commit

  avatarUsers.push(
    getAvatarUserFromAuthor(commit.author, gitHubRepository, sha, accountLogin)
  )
  avatarUsers.push(
    ...commit.coAuthors.map(x =>
      getAvatarUserFromAuthor(x, gitHubRepository, sha, accountLogin)
    )
  )

  const coAuthoredByCommitter = commit.coAuthors.some(
    x => x.name === commit.committer.name && x.email === commit.committer.email
  )

  const webFlowCommitter =
    gitHubRepository !== null && isWebFlowCommitter(commit, gitHubRepository)

  if (
    !commit.authoredByCommitter &&
    !webFlowCommitter &&
    !coAuthoredByCommitter
  ) {
    avatarUsers.push(
      getAvatarUserFromAuthor(
        commit.committer,
        gitHubRepository,
        sha,
        accountLogin
      )
    )
  }

  // Copilot sometimes uses the copilot-swe-agent[bot] as its committer identity name.
  // Dotcom always resolves the user and shows the login leading to all Copilot commits
  // to show up as Copilot, we should do the same.
  if (gitHubRepository) {
    for (const au of avatarUsers) {
      if (
        au.name === 'copilot-swe-agent[bot]' &&
        parseStealthEmail(au.email, gitHubRepository.endpoint)?.login ===
          'Copilot'
      ) {
        au.name = 'Copilot'
      }
    }
  }

  const avatarUsersByIdentity = new Map<string, IAvatarUser>(
    avatarUsers.map(x => [x.name + x.email, x])
  )

  return [...avatarUsersByIdentity.values()]
}
