import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getAvatarUsersForCommit } from '../../src/models/avatar'
import { Commit } from '../../src/models/commit'
import { CommitIdentity } from '../../src/models/commit-identity'
import { gitHubRepoFixture } from '../helpers/github-repo-builder'

const author = new CommitIdentity('Mona', 'mona@corp.example', new Date())
const committer = new CommitIdentity('Hubot', 'hubot@corp.example', new Date())
const commit = new Commit(
  'abc123',
  'abc123',
  '',
  '',
  author,
  committer,
  [],
  [],
  []
)

describe('getAvatarUsersForCommit', () => {
  it('references the commit for every user in a private repository', () => {
    const gitHubRepository = gitHubRepoFixture({
      owner: 'corp',
      name: 'repo',
      isPrivate: true,
    })
    const users = getAvatarUsersForCommit(gitHubRepository, commit)

    assert.deepEqual(
      users.map(u => [u.email, u.commit]),
      [
        ['mona@corp.example', { owner: 'corp', name: 'repo', sha: 'abc123' }],
        ['hubot@corp.example', { owner: 'corp', name: 'repo', sha: 'abc123' }],
      ]
    )
  })

  it('includes the account that the repository is assigned to', () => {
    const gitHubRepository = gitHubRepoFixture({
      owner: 'corp',
      name: 'repo',
      isPrivate: true,
    })
    const users = getAvatarUsersForCommit(gitHubRepository, commit, 'mona_corp')

    assert.deepEqual(
      users.map(u => u.commit?.accountLogin),
      ['mona_corp', 'mona_corp']
    )
  })

  it("doesn't reference the commit in public repositories", () => {
    for (const isPrivate of [false, undefined]) {
      const gitHubRepository = gitHubRepoFixture({
        owner: 'desktop',
        name: 'desktop',
        isPrivate,
      })
      const users = getAvatarUsersForCommit(gitHubRepository, commit)

      assert.deepEqual(
        users.map(u => u.commit),
        [undefined, undefined]
      )
    }
  })

  it("doesn't reference the commit outside of GitHub repositories", () => {
    const users = getAvatarUsersForCommit(null, commit)

    assert.deepEqual(
      users.map(u => u.commit),
      [undefined, undefined]
    )
  })
})
